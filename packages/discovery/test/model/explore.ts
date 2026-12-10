// The explorer: seeded random interleavings of GitHub's changes, deliveries (late, twice, lost),
// asks for what does not exist, drains and scans under faults (a call failing, a 404 for a
// moment, a rate limit, a crash at any GitHub call or any D1 statement, GitHub changing in the
// middle of a run), with the invariants checked after every step, and convergence at quiescence.
//
// The invariants, as the package states them, checked from outside:
// - truth: every record a run wrote, GitHub showed that run (a row live, its name, visibility and
//   config file; a row retired; an account written; an installation forgotten);
// - tenancy: a row of installation I is written only from I's reads, and retired from another's
//   only when that one's read showed the repository there;
// - no installation forgotten (its account, secrets, settings) while GitHub has it;
// - an ask is removed only by a run that read what it asks after it was asked;
// - a run spends at most its budgets, GitHub's and D1's, and serves an ask when it can;
// - a rate limit or a spent budget counts no try against an ask;
// - at quiescence, the records are GitHub: with every delivery delivered, by the asks alone;
//   with some lost, after a scan.
import { Discovered } from "@mergeloop/workspace";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import { type DrainOptions, drainWith, SERVE, type Serve, UNIT_D1 } from "../../src/drain.ts";
import { scanWith } from "../../src/scan.ts";
import { Crash, Db, exec, probe, resetProbe, T0 } from "../support/db.ts";
import { type Fact, type Faults, fakeGitHub, type Ledger, newLedger } from "./fake.ts";
import { type Delivery, Rng, World } from "./world.ts";

/** What a broken drain changes, for the fixture. */
export interface Variant {
  readonly serve?: Serve;
  readonly store?: (
    d: Discovered["Service"],
  ) => Effect.Effect<Discovered["Service"], never, SqlClient.SqlClient>;
  /** The budgets the drain is given, instead of the run's. */
  readonly options?: (o: DrainOptions) => DrainOptions;
  /** The name each delivered repository ask's payload carried, by `installation/repo`. */
  readonly payloadNames?: Map<string, string>;
}

/** What an exploration did, so a test can say it reached each corner. */
export interface Stats {
  drains: number;
  scans: number;
  crashes: number;
  written: number;
  forgotten: number;
  escalated: number;
  retried: number;
  rateLimited: number;
  budgetSpent: number;
  midRunAsks: number;
  quiescentByAsks: number;
  quiescentByScan: number;
  transfers: number;
  recreated: number;
  renamed: number;
  suspended: number;
  uninstalled: number;
}

export const newStats = (): Stats => ({
  drains: 0,
  scans: 0,
  crashes: 0,
  written: 0,
  forgotten: 0,
  escalated: 0,
  retried: 0,
  rateLimited: 0,
  budgetSpent: 0,
  midRunAsks: 0,
  quiescentByAsks: 0,
  quiescentByScan: 0,
  transfers: 0,
  recreated: 0,
  renamed: 0,
  suspended: 0,
  uninstalled: 0,
});

export interface Violation {
  readonly seed: number;
  readonly step: number;
  readonly invariant: string;
  readonly detail: string;
  readonly trace: ReadonlyArray<string>;
}

interface Row {
  readonly name: string;
  readonly gone: boolean;
  readonly private: number | null;
  readonly config: number;
}

interface Snapshot {
  readonly repos: Map<string, Row>;
  readonly accounts: Map<number, string>;
  readonly secrets: Set<number>;
  readonly asks: Map<
    string,
    { readonly gen: number; readonly due: number; readonly tries: number }
  >;
}

const snapshot = Effect.gen(function* () {
  const repos = new Map<string, Row>();
  for (const r of yield* exec(
    "SELECT installation_id AS i, repo_id AS r, name, gone_at IS NOT NULL AS gone, private, has_config FROM repos",
  )) {
    repos.set(`${r.i}/${r.r}`, {
      name: String(r.name),
      gone: r.gone === 1,
      private: r.private as number | null,
      config: Number(r.has_config),
    });
  }
  const accounts = new Map<number, string>();
  for (const w of yield* exec("SELECT installation_id AS i, account FROM workspaces")) {
    accounts.set(Number(w.i), String(w.account));
  }
  const secrets = new Set<number>();
  for (const s of yield* exec("SELECT scope FROM secrets")) {
    secrets.add(Number(String(s.scope).slice("installation:".length)));
  }
  for (const s of yield* exec("SELECT installation_id AS i FROM workspace_settings")) {
    secrets.add(Number(s.i));
  }
  const asks = new Map<string, { gen: number; due: number; tries: number }>();
  for (const a of yield* exec(
    "SELECT installation AS i, repository AS r, gen, due_at AS due, tries FROM reread_asks",
  )) {
    asks.set(`${a.i}/${a.r}`, { gen: Number(a.gen), due: Number(a.due), tries: Number(a.tries) });
  }
  return { repos, accounts, secrets, asks } satisfies Snapshot;
});

const keyOf = (installationId: number, repoId: number) => `${installationId}/${repoId}`;

/** Whether GitHub showed this run that the installation has the repository. */
const member = (facts: ReadonlyArray<Fact>, i: number, r: number) =>
  facts.some(
    (f) =>
      (f.kind === "listing" && f.installationId === i && f.repos.some((x) => x.repoId === r)) ||
      (f.kind === "owner" && f.repoId === r && f.installationId === i),
  );

/** What a run wrote that GitHub did not show it: each a violation. */
const unshown = (before: Snapshot, after: Snapshot, facts: ReadonlyArray<Fact>, world: World) => {
  const out: Array<{ invariant: string; detail: string }> = [];
  for (const [key, a] of after.repos) {
    const [i, r] = key.split("/").map(Number) as [number, number];
    const b = before.repos.get(key);
    if (!a.gone) {
      const changed =
        b === undefined ||
        b.gone ||
        b.name !== a.name ||
        b.private !== a.private ||
        b.config !== a.config;
      if (!changed) continue;
      if (!member(facts, i, r)) {
        out.push({
          invariant: "tenancy",
          detail: `${key} live as ${a.name}: ${i} not shown to have ${r}`,
        });
        continue;
      }
      const named = facts.some(
        (f) =>
          (f.kind === "listing" &&
            f.installationId === i &&
            f.repos.some(
              (x) => x.repoId === r && x.name === a.name && Number(x.private) === a.private,
            )) ||
          (f.kind === "repository" &&
            f.installationId === i &&
            f.repoId === r &&
            f.name === a.name &&
            Number(f.private) === a.private),
      );
      if (!named)
        out.push({ invariant: "truth", detail: `${key} as ${a.name}/${a.private}: not shown` });
      const config = facts.some(
        (f) =>
          f.kind === "configured" &&
          f.installationId === i &&
          f.repoId === r &&
          (f.has === "missing" ? a.config === 0 : Number(f.has) === a.config),
      );
      if (!config) out.push({ invariant: "truth", detail: `${key} config ${a.config}: not shown` });
    } else if (b !== undefined && !b.gone) {
      const lacked = facts.some(
        (f) =>
          f.kind === "listing" && f.installationId === i && !f.repos.some((x) => x.repoId === r),
      );
      const instGone = facts.some(
        (f) => f.kind === "installation" && f.installationId === i && f.account === undefined,
      );
      const elsewhere = facts.some(
        (f) =>
          (f.kind === "listing" && f.installationId !== i && f.repos.some((x) => x.repoId === r)) ||
          (f.kind === "owner" &&
            f.repoId === r &&
            f.installationId !== undefined &&
            f.installationId !== i),
      );
      if (!lacked && !instGone && !elsewhere) {
        out.push({ invariant: "truth", detail: `${key} retired: GitHub did not show it gone` });
      }
    }
  }
  for (const key of before.repos.keys()) {
    if (!after.repos.has(key)) out.push({ invariant: "truth", detail: `${key} deleted` });
  }
  for (const [i, account] of after.accounts) {
    if (before.accounts.get(i) === account) continue;
    const shown = facts.some(
      (f) => f.kind === "installation" && f.installationId === i && f.account === account,
    );
    if (!shown)
      out.push({ invariant: "truth", detail: `account of ${i} as ${account}: not shown` });
  }
  const forgotten = new Set<number>();
  for (const i of before.accounts.keys()) if (!after.accounts.has(i)) forgotten.add(i);
  for (const i of before.secrets) if (!after.secrets.has(i)) forgotten.add(i);
  for (const i of forgotten) {
    const live = world.inst(i);
    if (live !== undefined && !live.deleted) {
      out.push({ invariant: "forgotten while GitHub has it", detail: `${i}` });
    }
    const shown = facts.some(
      (f) => f.kind === "installation" && f.installationId === i && f.account === undefined,
    );
    if (!shown)
      out.push({ invariant: "truth", detail: `${i} forgotten: GitHub did not show it gone` });
  }
  return out;
};

/** Asks removed in the run without a read of what they ask made after they were asked. */
const swallowed = (before: Snapshot, after: Snapshot, ledger: Ledger) => {
  const out: Array<{ invariant: string; detail: string }> = [];
  const keys = new Set([...before.asks.keys(), ...ledger.injected.map((x) => x.key)]);
  for (const key of keys) {
    if (after.asks.has(key)) continue;
    const [i, r] = key.split("/").map(Number) as [number, number];
    const since = Math.max(-1, ...ledger.injected.filter((x) => x.key === key).map((x) => x.at));
    // Its installation read after it; or, for a repository, the read of which installation has
    // it, which showed this one (and wrote it), or turned the ask into its installation's.
    const read =
      ledger.attempts.some(
        (a) =>
          a.at > since &&
          a.installationId === i &&
          (a.kind === "installation" || (r !== 0 && a.kind === "repository" && a.repoId === r)),
      ) ||
      (r !== 0 &&
        (ledger.facts.some(
          (f) => f.at > since && f.kind === "owner" && f.repoId === r && f.installationId === i,
        ) ||
          (after.asks.has(`${i}/0`) &&
            ledger.attempts.some((a) => a.at > since && a.kind === "owner" && a.repoId === r))));
    if (!read) out.push({ invariant: "ask kept", detail: `${key} removed with no read after it` });
  }
  return out;
};

/** The records against GitHub, at quiescence. */
const converged = (world: World, s: Snapshot) => {
  const out: Array<string> = [];
  const known = new Set(world.insts.map((i) => i.id));
  for (const i of world.insts) {
    const live = [...s.repos].filter(([k, row]) => k.startsWith(`${i.id}/`) && !row.gone);
    if (i.deleted) {
      if (s.accounts.has(i.id)) out.push(`${i.id} deleted, its account kept`);
      if (s.secrets.has(i.id)) out.push(`${i.id} deleted, its secrets kept`);
      if (live.length > 0) out.push(`${i.id} deleted, repositories live`);
      continue;
    }
    if (s.accounts.get(i.id) !== world.login(i.account)) {
      out.push(`${i.id} account ${s.accounts.get(i.id)} not ${world.login(i.account)}`);
    }
    if (i.suspended) continue;
    const want = world
      .reposOf(i)
      .map((r) => `${r.id}:${world.fullName(r)}:${Number(r.private)}:${Number(r.config)}`)
      .sort();
    const have = live
      .map(([k, row]) => `${k.split("/")[1]}:${row.name}:${row.private}:${row.config}`)
      .sort();
    if (JSON.stringify(want) !== JSON.stringify(have)) {
      out.push(`${i.id} has ${JSON.stringify(have)}, GitHub ${JSON.stringify(want)}`);
    }
  }
  for (const [k, row] of s.repos) {
    if (!row.gone && !known.has(Number(k.split("/")[0]))) out.push(`${k} live, no installation`);
  }
  for (const i of s.accounts.keys()) if (!known.has(i)) out.push(`account ${i}, no installation`);
  return out;
};

const pickFaults = (rng: Rng): Faults => {
  const at = () => (rng.chance(0.3) ? rng.int(10) : undefined);
  return {
    failAt: at(),
    notFoundAt: at(),
    rateLimitAt: rng.chance(0.5) ? at() : undefined,
    crashAt: rng.chance(0.5) ? at() : undefined,
    changeAt: at(),
  };
};

const BUDGETS = [3, 5, 12, 40];
const D1_BUDGETS = [4, 5, 12, 40];

/** One seed's exploration: the first violation, or none. */
export const explore = (
  seed: number,
  steps: number,
  variant: Variant = {},
  stats: Stats = newStats(),
) =>
  Effect.gen(function* () {
    resetProbe();
    const rng = new Rng(seed);
    const world = new World(rng);
    const real = yield* Discovered;
    const store = variant.store === undefined ? real : yield* variant.store(real);
    const trace: Array<string> = [];
    let now = T0;
    let pending: Array<Delivery> = [];
    let lost = false;
    const state: { ledger: Ledger; faults: Faults } = { ledger: newLedger(), faults: {} };
    /** D1 calls made by the world's asks during a run: not the run's. */
    let outside = 0;

    const deliver = (ds: ReadonlyArray<Delivery>) =>
      Effect.gen(function* () {
        for (const d of ds) {
          if (d.payloadName !== undefined)
            variant.payloadNames?.set(keyOf(d.installationId, d.repoId), d.payloadName);
        }
        const calls = probe.calls;
        // As `ask` asks, through the store the run uses, at the model's time.
        yield* store
          .ask(
            ds.map((d) => ({ installationId: d.installationId, repoId: d.repoId })),
            now,
          )
          .pipe(Effect.orDie);
        outside += probe.calls - calls;
      });

    // A delivery asked for while the Worker dies was not taken: GitHub sends it again.
    const gh = fakeGitHub(world, state, (ds) =>
      Effect.gen(function* () {
        const kept: Array<Delivery> = [];
        for (const d of ds) {
          if (Exit.isSuccess(yield* Effect.exit(deliver([d])))) kept.push(d);
          else pending.push(d);
        }
        return kept;
      }),
    );
    const services = Layer.mergeAll(gh, Layer.succeed(Discovered, store));

    const seeded = new Set<number>();
    const seedSecrets = Effect.gen(function* () {
      for (const i of world.insts) {
        // Once, while GitHub has it: a user's key, set in the dashboard.
        if (i.deleted || seeded.has(i.id)) continue;
        seeded.add(i.id);
        yield* exec(
          "INSERT OR IGNORE INTO secrets (scope, name, nonce, ciphertext, hint, key_id, updated_at) VALUES (?, 'key', x'00', x'00', '', 'k', 0)",
          `installation:${i.id}`,
        );
        yield* exec(
          "INSERT OR IGNORE INTO workspace_settings (installation_id, kind, settings, updated_at) VALUES (?, 'review', '{}', 0)",
          i.id,
        );
      }
    });

    /** A run of `effect`, checked; a violation, or none. */
    const checkedRun = <A, R>(
      what: string,
      faults: Faults,
      budgets: { readonly github: number; readonly d1: number },
      effect: Effect.Effect<A, unknown, R>,
      served?: (a: A) => boolean,
      expectProgress = false,
      quiescent = false,
      seen?: (a: A) => void,
    ) =>
      Effect.gen(function* () {
        // The secrets of installations made since: one per installation, as a user's key.
        yield* seedSecrets;
        const before = yield* snapshot;
        state.ledger = newLedger();
        state.faults = faults;
        outside = 0;
        const calls = probe.calls;
        const statements = probe.statements;
        // A crash at a D1 statement, sometimes; never while the world quiesces.
        if (!quiescent && faults.crashAt === undefined && rng.chance(0.15)) {
          probe.crashAt = statements + 1 + rng.int(12);
        }
        const exit = yield* Effect.exit(effect);
        const crashed = probe.dead;
        if (crashed) stats.crashes++;
        stats.midRunAsks += state.ledger.injected.length;
        const d1 = probe.calls - calls - outside;
        probe.dead = false;
        probe.crashAt = Number.POSITIVE_INFINITY;
        if (Exit.isFailure(exit) && !crashed) {
          const defect = Cause.squash(exit.cause);
          if (!(defect instanceof Crash) && Cause.hasDies(exit.cause)) {
            return [{ invariant: "no defect", detail: String(defect) }];
          }
        }
        if (Exit.isSuccess(exit)) seen?.(exit.value);
        const after = yield* snapshot;
        const out = [
          ...unshown(before, after, state.ledger.facts, world),
          ...swallowed(before, after, state.ledger),
        ];
        if (state.ledger.requests > budgets.github) {
          out.push({
            invariant: "bounded",
            detail: `${state.ledger.requests} GitHub requests > ${budgets.github}`,
          });
        }
        if (d1 > budgets.d1)
          out.push({ invariant: "bounded", detail: `${d1} D1 calls > ${budgets.d1}` });
        const injected =
          faults.failAt !== undefined ||
          faults.notFoundAt !== undefined ||
          faults.changeAt !== undefined;
        if (!injected) {
          for (const [key, a] of after.asks) {
            const b = before.asks.get(key);
            if (b !== undefined && a.tries > b.tries) {
              out.push({ invariant: "rate limit keeps the place", detail: `${key} counted a try` });
            }
          }
        }
        const quiet =
          faults.crashAt === undefined &&
          faults.rateLimitAt === undefined &&
          faults.failAt === undefined &&
          faults.notFoundAt === undefined &&
          !crashed;
        if (
          expectProgress &&
          quiet &&
          Exit.isSuccess(exit) &&
          served !== undefined &&
          [...before.asks.values()].some((a) => a.due <= now) &&
          !served(exit.value)
        ) {
          out.push({ invariant: "progress", detail: `${what} served nothing` });
        }
        trace.push(`${what}${crashed ? " (crashed)" : ""}`);
        if (out.length > 0) {
          trace.push(
            `  ledger: ${state.ledger.facts.map((f) => `${f.at}:${f.kind}:${"installationId" in f ? f.installationId : ""}/${"repoId" in f ? f.repoId : ""}`).join(" ")}`,
            `  injected: ${state.ledger.injected.map((x) => `${x.at}:${x.key}`).join(" ")}`,
            `  asks before: ${[...before.asks].map(([k, a]) => `${k}@${a.gen}`).join(" ")}`,
            `  asks after: ${[...after.asks].map(([k, a]) => `${k}@${a.gen}`).join(" ")}`,
            `  exit: ${Exit.isSuccess(exit) ? JSON.stringify(exit.value) : "failure"}`,
          );
        }
        return out;
      });

    const drainRun = (faults: Faults, github: number, d1: number, quiescent = false) => {
      const options: DrainOptions = {
        budget: github,
        d1Budget: d1,
        holdMs: 20 * 60 * 1000,
        holder: `run-${now}-${rng.int(1e9)}`,
      };
      stats.drains++;
      return checkedRun(
        `drain ${JSON.stringify(faults)} budget ${github}/${d1}`,
        faults,
        { github, d1 },
        Effect.provide(
          drainWith(now, variant.options?.(options) ?? options, variant.serve ?? SERVE),
          services,
        ),
        (d) => d.held || d.written + d.forgotten + d.escalated + d.retried > 0,
        // One unit's worst at the model's size: three requests; its hold, a `due`, and a unit.
        github >= 3 && d1 >= 2 + UNIT_D1,
        quiescent,
        (d) => {
          stats.written += d.written;
          stats.forgotten += d.forgotten;
          stats.escalated += d.escalated;
          stats.retried += d.retried;
          if (Option.isSome(d.rateLimitedUntil)) stats.rateLimited++;
          if (d.budgetSpent) stats.budgetSpent++;
        },
      );
    };

    const scanRun = (faults: Faults, github: number, quiescent = false, wrapped?: () => void) =>
      checkedRun(
        `scan ${JSON.stringify(faults)}`,
        faults,
        { github, d1: 3 + github },
        Effect.provide(scanWith(now, { budget: github, pages: 50 }), services),
        undefined,
        false,
        quiescent,
        (s) => {
          stats.scans++;
          if (s.wrapped) wrapped?.();
        },
      );

    const violation = (
      step: number,
      found: ReadonlyArray<{ invariant: string; detail: string }>,
    ) => {
      const first = found[0];
      return first === undefined
        ? undefined
        : ({
            seed,
            step,
            invariant: first.invariant,
            detail: first.detail,
            trace: trace.slice(-25),
          } satisfies Violation);
    };

    /** Delivers what is pending, then drains (and with `scan`, scans first) until no ask is left. */
    const quiesce = (step: number, withScan: boolean) =>
      Effect.gen(function* () {
        if (!withScan) {
          yield* deliver(pending);
          pending = [];
        } else {
          let wrapped = false;
          for (let n = 0; n < 20 && !wrapped; n++) {
            now += 3 * 3600_000;
            const v = violation(
              step,
              yield* scanRun({}, 100, true, () => {
                wrapped = true;
              }),
            );
            if (v !== undefined) return v;
          }
          if (!wrapped) return violation(step, [{ invariant: "scans", detail: "never wrapped" }]);
        }
        for (let n = 0; n < 200; n++) {
          now += 3 * 3600_000;
          const left = yield* exec("SELECT count(*) AS n FROM reread_asks");
          if (left[0]?.n === 0) break;
          const v = violation(step, yield* drainRun({}, 40, 40, true));
          if (v !== undefined) return v;
        }
        const s = yield* snapshot;
        if (s.asks.size > 0) {
          return violation(step, [
            { invariant: "drains", detail: `${s.asks.size} asks never drained` },
          ]);
        }
        const wrong = converged(world, s);
        if (withScan) stats.quiescentByScan++;
        else stats.quiescentByAsks++;
        return violation(
          step,
          wrong.map((detail) => ({
            invariant: withScan ? "convergence" : "convergence by the asks alone",
            detail,
          })),
        );
      });

    pending.push(...world.seed());
    for (let step = 0; step < steps; step++) {
      now += rng.int(5 * 60_000);
      const roll = rng.next();
      let found: ReadonlyArray<{ invariant: string; detail: string }> = [];
      if (roll < 0.3) {
        const { what, deliveries } = world.change();
        trace.push(`github: ${what}`);
        for (const [word, key] of [
          ["transfer", "transfers"],
          ["recreate", "recreated"],
          ["rename", "renamed"],
          ["suspend", "suspended"],
          ["uninstall", "uninstalled"],
        ] as const) {
          if (what.startsWith(word)) stats[key]++;
        }
        pending.push(...deliveries);
      } else if (roll < 0.52) {
        const i = rng.int(Math.max(1, pending.length));
        const d = pending[i];
        if (d !== undefined) {
          // Late, out of order; twice, sometimes.
          if (!rng.chance(0.2)) pending.splice(i, 1);
          trace.push(`deliver ${keyOf(d.installationId, d.repoId)}`);
          yield* deliver([d]);
        }
      } else if (roll < 0.55) {
        const i = rng.int(Math.max(1, pending.length));
        if (pending[i] !== undefined) {
          trace.push(`lose ${keyOf(pending[i].installationId, pending[i].repoId)}`);
          pending.splice(i, 1);
          lost = true;
        }
      } else if (roll < 0.6) {
        // An ask for what does not exist, or is another installation's.
        const inst = rng.pick(world.insts)?.id ?? 1;
        const repo = rng.pick(world.repos)?.id ?? 1;
        const d = rng.pick<Delivery>([
          { installationId: 999, repoId: 0 },
          { installationId: inst, repoId: repo },
          { installationId: inst, repoId: 99_999 },
          { installationId: 999, repoId: repo },
        ]);
        if (d !== undefined) {
          trace.push(`bogus ${keyOf(d.installationId, d.repoId)}`);
          yield* deliver([d]);
        }
      } else if (roll < 0.9) {
        const github = rng.pick(BUDGETS) ?? 40;
        const d1 = rng.pick(D1_BUDGETS) ?? 40;
        found = yield* drainRun(pickFaults(rng), github, d1);
      } else if (roll < 0.96) {
        found = yield* scanRun(pickFaults(rng), rng.pick([1, 2, 100]) ?? 100);
      } else {
        now += 2 * 3600_000;
        trace.push("time passes");
      }
      const v = violation(step, found);
      if (v !== undefined) return v;
      if (step % 60 === 59) {
        if (!lost) {
          const q = yield* quiesce(step, false);
          if (q !== undefined) return q;
        }
        const q = yield* quiesce(step, true);
        if (q !== undefined) return q;
        lost = false;
        trace.push("-- quiescent --");
      }
    }
    return undefined;
  }).pipe(Effect.provide(Db));
