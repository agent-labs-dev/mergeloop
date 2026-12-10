// The explorer: seeded random interleavings of GitHub's changes, deliveries (late, twice, lost),
// asks for what does not exist, drains and scans under faults, with the invariants checked after
// every step, and liveness, economy and convergence at quiescence. GitHub is `github.ts`, over
// HTTP, under the real `Installations` layer, with the sizes made small so a run crosses its pages,
// caps and budgets.
//
// The alphabet. GitHub's changes (`World.change`): accounts and installations made and deleted,
// suspended and unsuspended, accounts renamed, selections changed, repositories made, deleted,
// made again under their name, renamed, transferred, made public or private, their config file
// added or removed, GraphQL forbidden from showing them. Deliveries of those changes, late, out of
// order, twice, or lost; asks for what does not exist. Runs: a drain or a scan with a plan of
// faults (at one request: a 5xx for all its attempts or one, a 404, a 401, a 403, a rate limit,
// the Worker dying; at one D1 statement, the Worker dying; GitHub changing right after a request,
// its deliveries asked at once); a second drain or scan during a run; a drain past a run's hold
// during it; a run as another App. Time passing, days at a time.
//
// Checked after every step, from outside:
// - truth: every record a run wrote, GitHub showed that run: a row live, its name, visibility and
//   config file; a row retired (the installation's own read made in the run, and GitHub said it
//   gone: its one page lacking it, its name answering 404 or another repository, the App naming
//   another installation or none, the name going to another; or it written live in another
//   installation from that one's read); an account; a suspension; gone, and no longer gone;
// - tenancy: a row of installation I is written only from I's reads;
// - nothing of an installation (secrets, settings, account) deleted unless GitHub, as this App,
//   said it does not exist twice, a grace apart, with no sighting between;
// - what discovery never writes is as it was: `enabled`, `config_error`, `agent`, billing, seats;
// - an ask is removed only by a run that read what it asks after it was asked;
// - a run spends at most its budgets; one that could serve something serves something; a try is
//   counted only for a failure; a second run while one holds does nothing; a run as another App
//   does nothing at all.
// At quiescence: every ask served within a bound of runs; a repository's ask for a readable
// repository costs a repository read, not its installation's; a failing installation's ask waits
// longer each time while another's is served at once; and the records are GitHub: with every
// delivery delivered, by the asks alone; and after a scan.
import { Installations } from "@mergeloop/github";
import { Discovered, GONE_GAP_MS, GONE_GRACE_MS } from "@mergeloop/workspace";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  type Drained,
  type DrainOptions,
  drainWith,
  HOLD_MS,
  SERVE,
  type Serve,
  UNIT_D1,
} from "../../src/drain.ts";
import { type Scanned, scanWith } from "../../src/scan.ts";
import { Crash, Db, exec, probe, resetProbe, T0 } from "../support/db.ts";
import {
  appLayer,
  type Fact,
  type Fault,
  githubHttp,
  type Ledger,
  modelClock,
  newLedger,
  type Plan,
} from "./github.ts";
import { APP_ID, type Delivery, Rng, World } from "./world.ts";

/** The sizes the model runs at: small, so a run crosses them. */
export const SIZES = { perPage: 2, maxListingPages: 3, configPerQuery: 2, appPerPage: 2 };
const LARGEST = SIZES.perPage * SIZES.maxListingPages;
export const OPTIONS: Omit<DrainOptions, "holder" | "budget" | "d1Budget"> = {
  holdMs: HOLD_MS,
  unitsPerCall: 2,
  covered: 1,
  confirmCap: 1,
  forgetLimit: 1,
};

/** What a broken drain changes, for the fixture. */
export interface Variant {
  readonly serve?: Serve;
  readonly store?: (
    d: Discovered["Service"],
  ) => Effect.Effect<Discovered["Service"], never, SqlClient.SqlClient>;
  /** The budgets and sizes the drain is given, instead of the run's. */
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
  retired: number;
  forgotten: number;
  escalated: number;
  retried: number;
  tooLarge: number;
  rateLimited: number;
  budgetSpent: number;
  midRunAsks: number;
  heldOff: number;
  outlived: number;
  refused: number;
  unconfirmable: number;
  otherApp: number;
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
  retired: 0,
  forgotten: 0,
  escalated: 0,
  retried: 0,
  tooLarge: 0,
  rateLimited: 0,
  budgetSpent: 0,
  midRunAsks: 0,
  heldOff: 0,
  outlived: 0,
  refused: 0,
  unconfirmable: 0,
  otherApp: 0,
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
  /** What discovery never writes. */
  readonly kept: string;
}

interface State {
  readonly suspended: boolean;
  readonly gone: boolean;
}

interface Snapshot {
  readonly repos: Map<string, Row>;
  readonly accounts: Map<number, string>;
  /** Installations with any secret or setting, and what. */
  readonly keeping: Map<number, string>;
  readonly untouched: string;
  readonly states: Map<number, State>;
  readonly asks: Map<
    string,
    { readonly gen: number; readonly due: number; readonly tries: number }
  >;
}

const snapshot = Effect.gen(function* () {
  const repos = new Map<string, Row>();
  for (const r of yield* exec(
    `SELECT installation_id AS i, repo_id AS r, name, gone_at IS NOT NULL AS gone, private,
      has_config, enabled, config_error, agent FROM repos`,
  )) {
    repos.set(`${r.i}/${r.r}`, {
      name: String(r.name),
      gone: r.gone === 1,
      private: r.private as number | null,
      config: Number(r.has_config),
      kept: JSON.stringify([r.enabled, r.config_error, r.agent]),
    });
  }
  const accounts = new Map<number, string>();
  for (const w of yield* exec("SELECT installation_id AS i, account FROM workspaces")) {
    accounts.set(Number(w.i), String(w.account));
  }
  const keeping = new Map<number, string>();
  const add = (i: number, what: string) => keeping.set(i, `${keeping.get(i) ?? ""}${what};`);
  for (const s of yield* exec("SELECT scope, name FROM secrets ORDER BY 1, 2")) {
    add(Number(String(s.scope).slice("installation:".length)), `secret ${s.name}`);
  }
  for (const s of yield* exec(
    "SELECT installation_id AS i, kind FROM workspace_settings ORDER BY 1, 2",
  )) {
    add(Number(s.i), `settings ${s.kind}`);
  }
  const untouched = JSON.stringify([
    yield* exec("SELECT * FROM billing ORDER BY installation_id"),
    yield* exec("SELECT * FROM seats ORDER BY installation_id, login"),
  ]);
  const states = new Map<number, State>();
  for (const s of yield* exec(
    "SELECT installation_id AS i, suspended_at, gone_at FROM installation_states",
  )) {
    states.set(Number(s.i), { suspended: s.suspended_at !== null, gone: s.gone_at !== null });
  }
  const asks = new Map<string, { gen: number; due: number; tries: number }>();
  for (const a of yield* exec(
    "SELECT installation AS i, repository AS r, gen, due_at AS due, tries FROM reread_asks",
  )) {
    asks.set(`${a.i}/${a.r}`, { gen: Number(a.gen), due: Number(a.due), tries: Number(a.tries) });
  }
  return { repos, accounts, keeping, untouched, states, asks } satisfies Snapshot;
});

const keyOf = (installationId: number, repoId: number) => `${installationId}/${repoId}`;

type Found = { invariant: string; detail: string };

/** Whether GitHub showed this run that installation `i` has repository `r`. */
const member = (facts: ReadonlyArray<Fact>, i: number, r: number) =>
  facts.some(
    (f) =>
      (f.kind === "page" && f.installationId === i && f.repos.some((x) => x.repoId === r)) ||
      (f.kind === "owner" && f.repoId === r && f.installationId === i),
  );

/** What a run wrote that GitHub did not show it. */
const unshown = (before: Snapshot, after: Snapshot, facts: ReadonlyArray<Fact>) => {
  const out: Array<Found> = [];
  const readOf = (i: number) =>
    facts.some((f) => f.kind === "installation" && f.installationId === i && f.app === APP_ID);
  for (const [key, a] of after.repos) {
    const [i, r] = key.split("/").map(Number) as [number, number];
    const b = before.repos.get(key);
    if (b !== undefined && b.kept !== a.kept) {
      out.push({ invariant: "untouched", detail: `${key} ${b.kept} became ${a.kept}` });
    }
    if (!a.gone) {
      const changed =
        b === undefined ||
        b.gone ||
        b.name !== a.name ||
        b.private !== a.private ||
        b.config !== a.config;
      if (!changed) continue;
      // Brought back as it was by a sighting of its installation: what a 404 retired.
      const revived =
        b?.gone === true &&
        b.name === a.name &&
        b.private === a.private &&
        b.config === a.config &&
        facts.some(
          (f) =>
            f.kind === "installation" &&
            f.installationId === i &&
            f.app === APP_ID &&
            f.account !== undefined,
        );
      if (revived) continue;
      if (!member(facts, i, r)) {
        out.push({
          invariant: "tenancy",
          detail: `${key} live as ${a.name}: ${i} not shown to have ${r}`,
        });
        continue;
      }
      const named = facts.some(
        (f) =>
          (f.kind === "page" &&
            f.installationId === i &&
            f.repos.some(
              (x) => x.repoId === r && x.name === a.name && Number(x.private) === a.private,
            )) ||
          (f.kind === "repo" &&
            f.installationId === i &&
            f.repoId === r &&
            f.name === a.name &&
            Number(f.private) === a.private),
      );
      if (!named) {
        out.push({ invariant: "truth", detail: `${key} as ${a.name}/${a.private}: not shown` });
      }
      const was = b === undefined ? 0 : b.config;
      const config = facts.some(
        (f) =>
          f.kind === "node" &&
          f.installationId === i &&
          f.repoId === r &&
          (f.has === "unreadable"
            ? a.config === was
            : f.has === "missing"
              ? a.config === 0
              : Number(f.has) === a.config),
      );
      if (!config) out.push({ invariant: "truth", detail: `${key} config ${a.config}: not shown` });
    } else if (b !== undefined && !b.gone) {
      const instGone = facts.some(
        (f) =>
          f.kind === "installation" &&
          f.installationId === i &&
          f.account === undefined &&
          f.app === APP_ID,
      );
      // Written live in another installation, from GitHub's word there.
      const elsewhere = [...after.repos].some(
        ([k, x]) =>
          !x.gone &&
          k.endsWith(`/${r}`) &&
          !k.startsWith(`${i}/`) &&
          member(facts, Number(k.split("/")[0]), r),
      );
      const onePage = facts.some(
        (f) =>
          f.kind === "page" &&
          f.installationId === i &&
          f.page === 1 &&
          f.total <= f.perPage &&
          !f.repos.some((x) => x.repoId === r),
      );
      const confirmed = facts.some(
        (f) =>
          (f.kind === "repo" &&
            f.installationId === i &&
            (f.asked === b.name || f.asked === `#${r}`) &&
            (f.repoId ?? f.movedTo) !== r) ||
          (f.kind === "owner" && f.repoId === r && f.installationId !== i),
      );
      const nameTaken = facts.some(
        (f) =>
          f.kind === "page" &&
          f.installationId === i &&
          f.repos.some((x) => x.repoId !== r && x.name === b.name),
      );
      const lacked = readOf(i) && (onePage || confirmed || nameTaken);
      if (!instGone && !elsewhere && !lacked) {
        out.push({ invariant: "truth", detail: `${key} retired: GitHub did not show it gone` });
      }
    }
  }
  for (const key of before.repos.keys()) {
    if (!after.repos.has(key)) out.push({ invariant: "truth", detail: `${key} deleted` });
  }
  if (before.untouched !== after.untouched) {
    out.push({ invariant: "untouched", detail: "billing or seats changed" });
  }
  for (const [i, account] of after.accounts) {
    if (before.accounts.get(i) === account) continue;
    const shown = facts.some(
      (f) =>
        f.kind === "installation" &&
        f.installationId === i &&
        f.account === account &&
        f.app === APP_ID,
    );
    if (!shown) {
      out.push({ invariant: "truth", detail: `account of ${i} as ${account}: not shown` });
    }
  }
  for (const [i, s] of after.states) {
    const was = before.states.get(i);
    const said = (gone: boolean, suspended?: boolean) =>
      facts.some(
        (f) =>
          f.kind === "installation" &&
          f.installationId === i &&
          f.app === APP_ID &&
          (gone
            ? f.account === undefined
            : f.account !== undefined && (suspended === undefined || f.suspended === suspended)),
      );
    if (s.gone && !(was?.gone ?? false) && !said(true)) {
      out.push({ invariant: "truth", detail: `${i} gone: not shown` });
    }
    if (!s.gone && (was?.gone ?? false) && !said(false)) {
      out.push({ invariant: "truth", detail: `${i} no longer gone: not shown` });
    }
    if (s.suspended !== (was?.suspended ?? false) && !said(false, s.suspended)) {
      out.push({ invariant: "truth", detail: `${i} suspended ${s.suspended}: not shown` });
    }
  }
  return out;
};

/** What of an installation was deleted, which GitHub did not say twice, a grace apart, it lacks. */
const forgotten = (
  before: Snapshot,
  after: Snapshot,
  history: ReadonlyMap<number, ReadonlyArray<{ t: number; gone: boolean }>>,
) => {
  const out: Array<Found> = [];
  const lost = new Set<number>();
  for (const [i, k] of before.keeping) if (after.keeping.get(i) !== k) lost.add(i);
  for (const i of before.accounts.keys()) if (!after.accounts.has(i)) lost.add(i);
  for (const i of lost) {
    // This App's answers, in time: a 200 ends a streak, and so does a gap past `GONE_GAP_MS`;
    // the last streak must span the grace.
    let start: number | undefined;
    let last = 0;
    let ok = false;
    for (const s of [...(history.get(i) ?? [])].sort((a, b) => a.t - b.t)) {
      if (!s.gone) {
        start = undefined;
        ok = false;
      } else {
        if (start === undefined || s.t - last > GONE_GAP_MS) start = s.t;
        last = Math.max(last, s.t);
        ok = s.t - start >= GONE_GRACE_MS;
      }
    }
    if (!ok) {
      out.push({
        invariant: "deleted only after a streak of 404s through the grace",
        detail: `${i}`,
      });
    }
  }
  return out;
};

/** Asks removed in the run without a read of what they ask made after they were asked. */
const swallowed = (
  before: Snapshot,
  after: Snapshot,
  ledger: Ledger,
  injected: ReadonlyArray<{ at: number; key: string }>,
) => {
  const out: Array<Found> = [];
  const keys = new Set([...before.asks.keys(), ...injected.map((x) => x.key)]);
  for (const key of keys) {
    if (after.asks.has(key)) continue;
    const [i, r] = key.split("/").map(Number) as [number, number];
    const since = Math.max(-1, ...injected.filter((x) => x.key === key).map((x) => x.at));
    const facts = ledger.facts.filter((f) => f.at > since);
    const read =
      facts.some((f) => f.kind === "installation" && f.installationId === i) ||
      (r !== 0 &&
        (facts.some(
          (f) =>
            (f.kind === "repo" || f.kind === "node") && f.installationId === i && f.repoId === r,
        ) ||
          (after.asks.has(`${i}/0`) &&
            ledger.seen.some(
              (q) => q.index > since && (q.kind === "repo" || q.kind === "owner"),
            )) ||
          // No row, no name to read by: the installation was asked for.
          after.asks.has(`${i}/0`)));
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
      if (s.keeping.has(i.id)) out.push(`${i.id} deleted, its secrets or settings kept`);
      if (live.length > 0) out.push(`${i.id} deleted, repositories live`);
      continue;
    }
    if (s.accounts.get(i.id) !== world.login(i.account)) {
      out.push(`${i.id} account ${s.accounts.get(i.id)} not ${world.login(i.account)}`);
    }
    const state = s.states.get(i.id);
    if ((state?.suspended ?? false) !== i.suspended) {
      out.push(`${i.id} suspended is not ${i.suspended}`);
    }
    if (state?.gone ?? false) out.push(`${i.id} gone, but GitHub has it`);
    if (i.suspended || world.reposOf(i).length > LARGEST) continue;
    const want = world
      .reposOf(i)
      .map(
        (r) =>
          `${r.id}:${world.fullName(r)}:${Number(r.private)}:${r.forbidden === true ? "?" : Number(r.config)}`,
      )
      .sort();
    const have = live
      .map(([k, row]) => {
        const id = Number(k.split("/")[1]);
        const forbidden = world.repo(id)?.forbidden === true;
        return `${id}:${row.name}:${row.private}:${forbidden ? "?" : row.config}`;
      })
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

const BUDGETS = [3, 6, 12, 60];
const D1_BUDGETS = [4, 5, 8, 40];

/** One seed's exploration: the first violation, or none. */
export const explore = (
  seed: number,
  steps: number,
  variant: Variant = {},
  stats: Stats = newStats(),
) =>
  Effect.gen(function* () {
    resetProbe();
    const sqlContext = yield* Effect.context<SqlClient.SqlClient>();
    /** The store's records, from within a run's hook: none of the run's calls. */
    const snapNow = Effect.suspend(() => {
      const calls = probe.calls;
      return Effect.orDie(Effect.provide(snapshot, sqlContext)).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            outside += probe.calls - calls;
          }),
        ),
      );
    });
    const rng = new Rng(seed);
    const world = new World(rng);
    const real = yield* Discovered;
    const store = variant.store === undefined ? real : yield* variant.store(real);
    const trace: Array<string> = [];
    let now = T0;
    let pending: Array<Delivery> = [];
    let lost = false;
    const state: { ledger: Ledger; plan: Plan; now: number } = {
      ledger: newLedger(),
      plan: {},
      now,
    };
    const http = githubHttp(world, state);
    const ghFor = (appId: number) =>
      Installations.layerWith(SIZES).pipe(
        Layer.provide(appLayer(http, appId)),
        Layer.provide(http),
      );
    const gh = ghFor(APP_ID);
    /**
     * As `appId`; a run within another gets an `Installations` of its own, as another Worker has:
     * sharing the outer one's tokens, it would wait on a mint the outer waits on it to finish.
     */
    const services = (appId = APP_ID, own = false) =>
      Layer.mergeAll(
        appId === APP_ID && !own ? gh : ghFor(appId),
        Layer.succeed(Discovered, store),
      );
    /** Installation sightings, as this App, over every run: for the deleting rule. */
    const history = new Map<number, Array<{ t: number; gone: boolean }>>();
    /** D1 calls made outside the run being checked: deliveries, and runs within it. */
    let outside = 0;
    let injected: Array<{ at: number; key: string }> = [];
    /** Requests of runs within the run being checked. */
    let nestedRequests = 0;
    let inner = false;

    const deliver = (ds: ReadonlyArray<Delivery>, at = now) =>
      Effect.gen(function* () {
        for (const d of ds) {
          if (d.payloadName !== undefined) {
            variant.payloadNames?.set(keyOf(d.installationId, d.repoId), d.payloadName);
          }
        }
        const calls = probe.calls;
        yield* store
          .ask(
            ds.map((d) => ({ installationId: d.installationId, repoId: d.repoId })),
            at,
          )
          .pipe(Effect.orDie);
        outside += probe.calls - calls;
      });

    const seeded = new Set<string>();
    /** What people set: on each installation once seen, and on each live row once seen. */
    const seedPeople = Effect.gen(function* () {
      for (const w of yield* exec("SELECT installation_id AS i FROM workspaces")) {
        const i = Number(w.i);
        if (seeded.has(`i${i}`)) continue;
        seeded.add(`i${i}`);
        yield* exec(
          "INSERT OR IGNORE INTO secrets (scope, name, nonce, ciphertext, hint, key_id, updated_at) VALUES (?, 'key', x'00', x'00', '', 'k', 0)",
          `installation:${i}`,
        );
        yield* exec(
          "INSERT OR IGNORE INTO workspace_settings (installation_id, kind, settings, updated_at) VALUES (?, 'review', '{}', 0)",
          i,
        );
        yield* exec(
          "INSERT OR IGNORE INTO billing (installation_id, stripe_customer, stripe_subscription, stripe_item, status, quantity, trial_end) VALUES (?, 'c', 's', 'i', 'active', 1, 0)",
          i,
        );
        yield* exec(
          "INSERT OR IGNORE INTO seats (installation_id, login, added_at) VALUES (?, 'someone', 0)",
          i,
        );
      }
      for (const r of yield* exec(
        "SELECT installation_id AS i, repo_id AS r FROM repos WHERE gone_at IS NULL",
      )) {
        const key = `r${r.i}/${r.r}`;
        if (seeded.has(key)) continue;
        seeded.add(key);
        if (rng.chance(0.5)) {
          yield* exec(
            "UPDATE repos SET enabled = ?, config_error = ?, agent = '[]' WHERE installation_id = ? AND repo_id = ?",
            rng.chance(0.5) ? 1 : 0,
            rng.chance(0.5) ? "bad yaml" : null,
            r.i,
            r.r,
          );
        }
      }
    });

    const remember = (facts: ReadonlyArray<Fact>) => {
      for (const f of facts) {
        if (f.kind !== "installation" || f.app !== APP_ID) continue;
        const list = history.get(f.installationId) ?? [];
        list.push({ t: f.t, gone: f.account === undefined });
        history.set(f.installationId, list);
      }
    };

    /**
     * A run's plan: each request faulted on its own, at a rate the run draws (none, now and then,
     * often), whatever the request before it answered; GitHub changing right after one request.
     */
    const pickPlan = (): { plan: Plan; faulted: boolean; changed: boolean } => {
      const rate = rng.pick([0, 0, 0.05, 0.15, 0.3]) ?? 0;
      const kinds: ReadonlyArray<Fault> = [
        { status: 502, times: 5 },
        { status: 502 },
        { status: 404 },
        { status: 401 },
        { status: 403 },
        { status: 451 },
        { status: 429, headers: { "retry-after": "60" } },
      ];
      const changeAt = rng.chance(0.3) ? rng.int(12) : undefined;
      return {
        faulted: rate > 0,
        changed: changeAt !== undefined,
        plan: {
          at: () => {
            if (inner || !rng.chance(rate)) return undefined;
            return rng.chance(0.05) ? { crash: true } : rng.pick(kinds);
          },
          after: (r) =>
            inner || r.index !== changeAt || probe.dead
              ? Effect.void
              : Effect.gen(function* () {
                  const { what, deliveries } = world.change();
                  trace.push(`  github mid-run: ${what}`);
                  for (const d of deliveries) {
                    if (Exit.isSuccess(yield* Effect.exit(deliver([d])))) {
                      injected.push({ at: r.index, key: keyOf(d.installationId, d.repoId) });
                    } else pending.push(d);
                  }
                }),
        },
      };
    };

    const clocked = <A, E, R>(self: Effect.Effect<A, E, R>, at: number) =>
      Effect.provideService(
        self,
        Clock.Clock,
        modelClock(() => at),
      );

    const drainOptions = (github: number, d1: number, holder: string): DrainOptions => {
      const o = { ...OPTIONS, budget: github, d1Budget: d1, holder };
      return variant.options?.(o) ?? o;
    };

    const runDrain = (
      at: number,
      github: number,
      d1: number,
      holder: string,
      appId = APP_ID,
      own = false,
    ) =>
      clocked(
        Effect.provide(
          drainWith(at, drainOptions(github, d1, holder), variant.serve ?? SERVE),
          services(appId, own),
        ),
        at,
      );
    const runScan = (at: number, github: number, holder: string, appId = APP_ID, own = false) =>
      clocked(
        Effect.provide(scanWith(at, { budget: github, pages: 50, holder }), services(appId, own)),
        at,
      );

    /** A run nested in the one being checked: its calls are not that run's. */
    const nested = <A, E>(self: Effect.Effect<A, E, never>) =>
      Effect.gen(function* () {
        const calls = probe.calls;
        inner = true;
        const exit = yield* Effect.exit(self);
        inner = false;
        outside += probe.calls - calls;
        return exit;
      });

    /**
     * A run within the one being checked: the outer's request it came after, the store before
     * and after it, its own facts, and whether it ran past the outer's hold.
     */
    const split: {
      within?: {
        readonly cut: number;
        readonly from: Snapshot;
        readonly to: Snapshot;
        readonly ledger: Ledger;
        readonly outlived: boolean;
      };
    } = {};

    /** The run within the one being checked, as its hook left it. */
    const innerRun = () => split.within;

    /** The records apart from asks: what a run past its hold must not change. */
    const records = (x: Snapshot) =>
      JSON.stringify([[...x.repos], [...x.keeping], [...x.accounts], [...x.states], x.untouched]);

    /** A run of `effect`, checked: the violations found. */
    const checkedRun = <A, R>(
      what: string,
      budgets: { readonly github: number; readonly d1: number },
      effect: Effect.Effect<A, unknown, R>,
      opts: {
        readonly faulted?: boolean;
        readonly changed?: boolean;
        readonly quiescent?: boolean;
        readonly served?: (a: A) => boolean;
        readonly seen?: (a: A) => void;
      } = {},
    ) =>
      Effect.gen(function* () {
        yield* seedPeople;
        const before = yield* snapshot;
        state.ledger = newLedger();
        state.now = now;
        outside = 0;
        nestedRequests = 0;
        injected = [];
        split.within = undefined;
        const calls = probe.calls;
        if (!opts.quiescent && rng.chance(0.12)) {
          probe.crashAt = probe.statements + 1 + rng.int(12);
        }
        // A write the store refuses, as D1 refuses one, now and then.
        const refusing = !opts.quiescent && rng.chance(0.08);
        probe.refuseWrite = refusing;
        probe.refused = 0;
        const exit = yield* Effect.exit(effect);
        const crashed = probe.dead;
        const refused = probe.refused > 0;
        if (crashed) stats.crashes++;
        if (refused) stats.refused++;
        const d1 = probe.calls - calls - outside;
        probe.dead = false;
        probe.crashAt = Number.POSITIVE_INFINITY;
        probe.refuseWrite = false;
        stats.midRunAsks += injected.length;
        remember(state.ledger.facts);
        const out: Array<Found> = [];
        if (Exit.isSuccess(exit)) opts.seen?.(exit.value);
        // A refusal is its unit's failure: the run goes on, unless it lost its hold.
        if (refused && !crashed && Exit.isFailure(exit)) {
          const error = Cause.squash(exit.cause);
          const reason = String((error as { reason?: unknown }).reason ?? error);
          if (!reason.includes("no longer holds")) {
            out.push({ invariant: "a refusal is its unit's alone", detail: reason.slice(0, 200) });
          }
        }
        if (Exit.isFailure(exit) && !crashed && Cause.hasDies(exit.cause)) {
          const defect = Cause.squash(exit.cause);
          if (!(defect instanceof Crash)) {
            out.push({ invariant: "no defect", detail: String(defect) });
          }
        }
        const after = yield* snapshot;
        const outer = state.ledger;
        const within = innerRun();
        if (within === undefined) {
          out.push(
            ...unshown(before, after, outer.facts),
            ...swallowed(before, after, outer, injected),
          );
        } else {
          // Each run's writes from its own facts; a run past its hold changes nothing after it
          // was taken over.
          const w = within;
          const ahead = outer.facts.filter((f) => f.at <= w.cut);
          out.push(
            ...unshown(before, w.from, ahead),
            ...unshown(w.from, w.to, w.ledger.facts),
            ...swallowed(w.from, w.to, w.ledger, []),
          );
          if (w.outlived) {
            if (records(w.to) !== records(after)) {
              out.push({
                invariant: "a run past its hold writes nothing",
                detail: "the outer run changed records after it was taken over",
              });
            }
          } else {
            out.push(...unshown(w.to, after, outer.facts));
          }
        }
        out.push(...forgotten(before, after, history));
        // Seen alive, and nothing gone after it in the run: not gone, whatever failed.
        for (const [i, st] of after.states) {
          const last = [...outer.facts, ...(within?.ledger.facts ?? [])]
            .filter((f) => f.kind === "installation" && f.installationId === i && f.app === APP_ID)
            .at(-1);
          if (
            within === undefined &&
            last !== undefined &&
            last.kind === "installation" &&
            last.account !== undefined &&
            st.gone
          ) {
            out.push({ invariant: "seen alive is not gone", detail: `${i}` });
          }
        }
        const requests = state.ledger.requests - nestedRequests;
        if (requests > budgets.github) {
          out.push({
            invariant: "bounded",
            detail: `${requests} GitHub requests > ${budgets.github}`,
          });
        }
        if (d1 > budgets.d1) {
          out.push({ invariant: "bounded", detail: `${d1} D1 calls > ${budgets.d1}` });
        }
        if (!opts.faulted && !opts.changed && !crashed) {
          for (const [key, a] of after.asks) {
            const b = before.asks.get(key);
            if (b === undefined || a.tries <= b.tries) continue;
            // A try for a failure, an installation too large, or a read that had the whole
            // budget and could not finish; never for anything else.
            const reason =
              requests >= budgets.github ||
              state.ledger.seen.some((r) => r.kind === "listing" || r.kind === "mint");
            if (!reason) out.push({ invariant: "a try only for a failure", detail: key });
          }
        }
        if (
          opts.served !== undefined &&
          !opts.faulted &&
          !crashed &&
          Exit.isSuccess(exit) &&
          budgets.d1 >= 2 + UNIT_D1 &&
          [...before.asks.values()].some((a) => a.due <= now) &&
          !opts.served(exit.value)
        ) {
          out.push({ invariant: "progress", detail: `${what} served nothing` });
        }
        trace.push(`${what}${crashed ? " (crashed)" : ""}`);
        if (out.length > 0) {
          trace.push(
            `  requests: ${state.ledger.seen.map((r) => `${r.index}:${r.kind}:${r.path}`).join(" ")}`,
            `  facts: ${JSON.stringify(state.ledger.facts).slice(0, 1500)}`,
            `  asks before: ${[...before.asks].map(([k, a]) => `${k}@${a.gen}/${a.due}`).join(" ")}`,
            `  asks after: ${[...after.asks].map(([k, a]) => `${k}@${a.gen}/${a.due}`).join(" ")}`,
            `  exit: ${Exit.isSuccess(exit) ? JSON.stringify(exit.value) : String(Cause.squash(exit.cause))}`,
          );
        }
        return out;
      });

    const tallied = (d: Drained) => {
      stats.written += d.written;
      stats.retired += d.retired;
      stats.forgotten += d.forgotten;
      stats.escalated += d.escalated;
      stats.retried += d.retried;
      stats.tooLarge += d.tooLarge.length;
      if (Option.isSome(d.rateLimitedUntil)) stats.rateLimited++;
      if (d.budgetSpent) stats.budgetSpent++;
    };
    const servedSome = (d: Drained) =>
      d.held || d.written + d.retired + d.forgotten + d.escalated + d.retried > 0;

    let runs = 0;
    const holder = (kind: string) => `${kind}-${seed}-${runs++}`;

    const drainStep = (github: number, d1: number) =>
      Effect.gen(function* () {
        const { plan, faulted, changed } = pickPlan();
        // A second run during this one: at the same moment (it must find this one holding), or
        // past this one's hold (it takes over; this one's writes must then not happen).
        const k = rng.chance(0.25) ? rng.int(8) : undefined;
        const mode = rng.pick(["drain", "scan", "outlive"] as const) ?? "drain";
        const others: Array<Exit.Exit<{ readonly held: boolean }, unknown>> = [];
        state.plan = {
          at: plan.at,
          after: (r) =>
            Effect.gen(function* () {
              yield* plan.after?.(r) ?? Effect.void;
              if (r.index !== k || inner || probe.dead) return;
              const at = mode === "outlive" ? now + OPTIONS.holdMs + 1 : now;
              const from = yield* snapNow;
              const outerLedger = state.ledger;
              const cut = r.index;
              state.ledger = newLedger();
              const outerNow = state.now;
              state.now = at;
              const exit = yield* nested<{ readonly held: boolean }, unknown>(
                mode === "scan"
                  ? runScan(at, 60, holder("inner"), APP_ID, true)
                  : runDrain(at, 60, 40, holder("inner"), APP_ID, true),
              );
              const ledger = state.ledger;
              remember(ledger.facts);
              state.ledger = outerLedger;
              state.now = outerNow;
              split.within = {
                cut,
                from,
                to: yield* snapNow,
                ledger,
                outlived: mode === "outlive",
              };
              others.push(exit);
              if (mode === "outlive") stats.outlived++;
              trace.push(`  ${mode} within`);
            }),
        };
        stats.drains++;
        const found = yield* checkedRun(
          `drain budget ${github}/${d1}`,
          { github, d1 },
          runDrain(now, github, d1, holder("drain")),
          {
            faulted,
            changed: changed || k !== undefined,
            served: servedSome,
            seen: tallied,
          },
        );
        for (const exit of others) {
          if (mode === "outlive" || !Exit.isSuccess(exit)) continue;
          stats.heldOff++;
          if (!exit.value.held) {
            found.push({ invariant: "one run at a time", detail: `a ${mode} ran within a drain` });
          }
        }
        if (mode === "outlive" && others.length > 0) now += OPTIONS.holdMs + 1;
        return found;
      });

    const scanStep = (github: number) =>
      Effect.gen(function* () {
        const { plan, faulted, changed } = pickPlan();
        state.plan = plan;
        stats.scans++;
        return yield* checkedRun(
          `scan budget ${github}`,
          { github, d1: 3 + github },
          runScan(now, github, holder("scan")),
          { faulted, changed },
        );
      });

    const otherAppStep = Effect.gen(function* () {
      const app = yield* exec("SELECT app_id FROM reread_app");
      if (app.length === 0) return [] as Array<Found>;
      state.plan = {};
      const before = yield* snapshot;
      state.ledger = newLedger();
      const d = yield* Effect.exit(runDrain(now, 60, 40, holder("other"), APP_ID + 1));
      const s = yield* Effect.exit(runScan(now, 60, holder("other"), APP_ID + 1));
      stats.otherApp++;
      trace.push("run as another App");
      const after = yield* snapshot;
      const out: Array<Found> = [];
      if (Exit.isSuccess(d) || Exit.isSuccess(s)) {
        out.push({
          invariant: "the App must be the App",
          detail: "a run as another App succeeded",
        });
      }
      if (state.ledger.seen.length > 0) {
        out.push({ invariant: "the App must be the App", detail: "another App asked GitHub" });
      }
      const all = (x: Snapshot) =>
        JSON.stringify([[...x.repos], [...x.asks], [...x.keeping], [...x.accounts], [...x.states]]);
      if (all(before) !== all(after)) {
        out.push({ invariant: "the App must be the App", detail: "another App wrote" });
      }
      return out;
    });

    const violation = (step: number, found: ReadonlyArray<Found>) => {
      const first = found[0];
      return first === undefined
        ? undefined
        : ({
            seed,
            step,
            invariant: first.invariant,
            detail: first.detail,
            trace: trace.slice(-30),
          } satisfies Violation);
    };

    /** Installations too large for the model's sizes to read. */
    const large = () =>
      new Set(
        world.insts.filter((i) => !i.deleted && world.reposOf(i).length > LARGEST).map((i) => i.id),
      );

    /**
     * Drains until nothing is due, within a bound of runs: but an installation too large to read,
     * which is tried each hour, and one gone, which is read again each hour through its grace.
     */
    const drainQuiet = (step: number, graceOver = false) =>
      Effect.gen(function* () {
        for (let n = 0; n < 40; n++) {
          now += 2 * 3600_000;
          const too = large();
          const due = (yield* exec(
            `SELECT installation AS i FROM reread_asks WHERE due_at <= ? AND (? OR NOT (repository = 0
              AND installation IN (SELECT installation_id FROM installation_states
                WHERE gone_at IS NOT NULL)))`,
            now,
            graceOver ? 1 : 0,
          )).filter((a) => !too.has(Number(a.i)));
          if (due.length === 0) return undefined;
          state.plan = {};
          const v = violation(
            step,
            yield* checkedRun(
              "quiet drain",
              { github: 60, d1: 40 },
              runDrain(now, 60, 40, holder("quiet")),
              { quiescent: true, served: servedSome, seen: tallied },
            ),
          );
          if (v !== undefined) return v;
        }
        const stuck = yield* exec("SELECT * FROM reread_asks WHERE due_at <= ?", now);
        const states = yield* exec("SELECT * FROM installation_states");
        return violation(step, [
          {
            invariant: "liveness",
            detail: `asks still due after 40 runs: ${JSON.stringify(stuck)} states ${JSON.stringify(states)}`,
          },
        ]);
      });

    /** At quiescence: a repository's ask's cost, and a failing installation beside a healthy one. */
    const probes = (step: number) =>
      Effect.gen(function* () {
        const live = world.insts.filter(
          (i) => !i.deleted && !i.suspended && world.reposOf(i).length <= LARGEST,
        );
        const pick = rng.pick(live.flatMap((i) => world.reposOf(i).map((r) => [i, r] as const)));
        if (pick !== undefined) {
          const [i, r] = pick;
          yield* deliver([{ installationId: i.id, repoId: r.id }]);
          state.plan = {};
          const found = yield* checkedRun(
            "economy probe",
            { github: 60, d1: 40 },
            runDrain(now, 60, 40, holder("probe")),
            { quiescent: true },
          );
          const kinds = state.ledger.seen.map((q) => q.kind);
          const whole = state.ledger.seen.some(
            (q) => (q.kind === "listing" || q.kind === "installation") && q.installationId === i.id,
          );
          if (whole) {
            found.push({
              invariant: "economy",
              detail: `a repository's ask read its installation: ${kinds.join(",")}`,
            });
          }
          if ((yield* snapshot).asks.has(keyOf(i.id, r.id))) {
            found.push({
              invariant: "economy",
              detail: "a readable repository's ask was not served",
            });
          }
          const v = violation(step, found);
          if (v !== undefined) return v;
        }
        // A live row a listing of several pages lacks, which GitHub will not answer for (451):
        // each read that cannot confirm it is a try, waiting longer each time; it stays live.
        const paged = rng.pick(live.filter((i) => world.reposOf(i).length > SIZES.perPage));
        if (paged !== undefined) {
          const id = 900_000 + paged.id;
          yield* exec(
            "INSERT OR REPLACE INTO repos (installation_id, repo_id, name) VALUES (?, ?, ?)",
            paged.id,
            id,
            `${world.login(paged.account)}/dmca-${paged.id}`,
          );
          yield* deliver([{ installationId: paged.id, repoId: 0 }]);
          const tries: Array<number> = [];
          const waits: Array<number> = [];
          for (let n = 0; n < 3; n++) {
            const ask = (yield* snapshot).asks.get(keyOf(paged.id, 0));
            if (ask === undefined) break;
            now = Math.max(now, ask.due);
            state.plan = {};
            const v = violation(
              step,
              yield* checkedRun(
                "unconfirmable probe",
                { github: 60, d1: 40 },
                runDrain(now, 60, 40, holder("probe")),
                { quiescent: true },
              ),
            );
            if (v !== undefined) return v;
            const after = (yield* snapshot).asks.get(keyOf(paged.id, 0));
            tries.push(after?.tries ?? -1);
            waits.push((after?.due ?? now) - now);
          }
          stats.unconfirmable++;
          const [w0 = 0, w1 = 0, w2 = 0] = waits;
          if (JSON.stringify(tries) !== "[1,2,3]" || !(w0 < w1 && w1 < w2)) {
            return violation(step, [
              {
                invariant: "no progress is a try",
                detail: `tries ${tries.join(",")}, waits ${waits.join(",")}`,
              },
            ]);
          }
          const row = yield* exec(
            "SELECT gone_at FROM repos WHERE installation_id = ? AND repo_id = ?",
            paged.id,
            id,
          );
          if (row[0]?.gone_at !== null) {
            return violation(step, [
              { invariant: "truth", detail: "a row GitHub would not answer for was retired" },
            ]);
          }
          // GitHub answers again: the row goes, and the installation's read settles.
          yield* exec("DELETE FROM repos WHERE repo_id = ?", id);
          yield* exec("UPDATE reread_asks SET due_at = ? WHERE installation = ?", now, paged.id);
          const settled = yield* drainQuiet(step);
          if (settled !== undefined) return settled;
        }
        const bad = rng.pick(live);
        const good = rng.pick(live.filter((i) => i !== bad));
        if (bad !== undefined && good !== undefined) {
          bad.brokenListing = true;
          yield* deliver([
            { installationId: bad.id, repoId: 0 },
            { installationId: good.id, repoId: 0 },
          ]);
          const waits: Array<number> = [];
          for (let n = 0; n < 3; n++) {
            state.plan = {};
            const found = yield* checkedRun(
              "backoff probe",
              { github: 60, d1: 40 },
              runDrain(now, 60, 40, holder("probe")),
              { quiescent: true },
            );
            const s = yield* snapshot;
            if (n === 0 && s.asks.has(keyOf(good.id, 0))) {
              found.push({
                invariant: "a failure holds back none",
                detail: "a healthy one waited",
              });
            }
            const ask = s.asks.get(keyOf(bad.id, 0));
            if (ask === undefined || ask.tries !== n + 1 || ask.due <= now) {
              found.push({
                invariant: "backoff",
                detail: `a failing ask: ${JSON.stringify(ask)} at ${now}`,
              });
            } else {
              waits.push(ask.due - now);
              now = ask.due;
            }
            const v = violation(step, found);
            if (v !== undefined) return v;
          }
          const [w0 = 0, w1 = 0, w2 = 0] = waits;
          if (!(w0 < w1 && w1 < w2)) {
            return violation(step, [{ invariant: "backoff", detail: `waits ${waits.join(",")}` }]);
          }
          bad.brokenListing = false;
          yield* deliver([{ installationId: bad.id, repoId: 0 }]);
        }
        return undefined;
      });

    /** Delivers what is pending (or scans), drains, waits out the grace, and checks. */
    const quiesce = (step: number, withScan: boolean) =>
      Effect.gen(function* () {
        if (!withScan) {
          yield* deliver(pending);
          pending = [];
        } else {
          // A whole pass: one that starts at the first page and reaches the last.
          let wrapped = false;
          for (let n = 0; n < 10 && !wrapped; n++) {
            now += 3 * 3600_000;
            state.plan = {};
            const from = yield* exec("SELECT next_page FROM reread_scan");
            const whole = from.length === 0 || from[0]?.next_page === 1;
            const v = violation(
              step,
              yield* checkedRun(
                "quiet scan",
                { github: 60, d1: 63 },
                runScan(now, 60, holder("quiet")),
                {
                  quiescent: true,
                  seen: (s: Scanned) => {
                    if (s.wrapped && whole) wrapped = true;
                  },
                },
              ),
            );
            if (v !== undefined) return v;
          }
          if (!wrapped) return violation(step, [{ invariant: "scans", detail: "never wrapped" }]);
        }
        const first = yield* drainQuiet(step);
        if (first !== undefined) return first;
        // The grace, walked as discovery's cron walks it: a run at each time an ask comes due,
        // so a gone installation's streak goes on without a gap.
        const graceEnd = now + GONE_GRACE_MS + GONE_GAP_MS;
        let walked = false;
        for (let n = 0; n < 2000; n++) {
          const next = yield* exec("SELECT min(due_at) AS at FROM reread_asks");
          const at = next[0]?.at;
          if (typeof at !== "number" || at > graceEnd) {
            walked = true;
            break;
          }
          // At least an hour on each run: an installation too large to read is tried hourly.
          now = Math.max(now + 3600_000, at);
          state.plan = {};
          const v = violation(
            step,
            yield* checkedRun(
              "grace drain",
              { github: 60, d1: 40 },
              runDrain(now, 60, 40, holder("grace")),
              { quiescent: true, seen: tallied },
            ),
          );
          if (v !== undefined) return v;
        }
        if (!walked)
          return violation(step, [{ invariant: "liveness", detail: "the grace never ended" }]);
        now = Math.max(now, graceEnd);
        const second = yield* drainQuiet(step, true);
        if (second !== undefined) return second;
        const s = yield* snapshot;
        const too = large();
        const left = [...s.asks.keys()].filter((k) => !too.has(Number(k.split("/")[0])));
        if (left.length > 0) {
          const states = yield* exec("SELECT * FROM installation_states");
          const rows = yield* exec("SELECT * FROM reread_asks");
          return violation(step, [
            {
              invariant: "drains",
              detail: `asks left: ${left.join(" ")} at ${now}: ${JSON.stringify(rows)} ${JSON.stringify(states)}`,
            },
          ]);
        }
        const wrong = converged(world, s);
        if (withScan) stats.quiescentByScan++;
        else stats.quiescentByAsks++;
        const v = violation(
          step,
          wrong.map((detail) => ({
            invariant: withScan ? "convergence" : "convergence by the asks alone",
            detail,
          })),
        );
        if (v !== undefined || !withScan) return v;
        const p = yield* probes(step);
        if (p !== undefined) return p;
        return yield* drainQuiet(step);
      });

    pending.push(...world.seed());
    // The first run, as the App, keeps it.
    yield* deliver(pending);
    pending = [];
    state.plan = {};
    const opening = violation(
      -1,
      yield* checkedRun(
        "first drain",
        { github: 60, d1: 40 },
        runDrain(now, 60, 40, holder("first")),
        { quiescent: true },
      ),
    );
    if (opening !== undefined) return opening;
    for (let step = 0; step < steps; step++) {
      if (process.env.MODEL_TRACE === "steps") {
        process.stderr.write(`  step ${step}: ${trace.at(-1) ?? ""}\n`);
      }
      now += rng.int(5 * 60_000);
      const roll = rng.next();
      let found: ReadonlyArray<Found> = [];
      if (roll < 0.28) {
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
      } else if (roll < 0.48) {
        const i = rng.int(Math.max(1, pending.length));
        const d = pending[i];
        if (d !== undefined) {
          if (!rng.chance(0.2)) pending.splice(i, 1);
          trace.push(`deliver ${keyOf(d.installationId, d.repoId)}`);
          yield* deliver([d]);
        }
      } else if (roll < 0.51) {
        const i = rng.int(Math.max(1, pending.length));
        const d = pending[i];
        if (d !== undefined) {
          trace.push(`lose ${keyOf(d.installationId, d.repoId)}`);
          pending.splice(i, 1);
          lost = true;
        }
      } else if (roll < 0.55) {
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
      } else if (roll < 0.85) {
        found = yield* drainStep(rng.pick(BUDGETS) ?? 60, rng.pick(D1_BUDGETS) ?? 40);
      } else if (roll < 0.92) {
        found = yield* scanStep(rng.pick([1, 2, 60]) ?? 60);
      } else if (roll < 0.94) {
        found = yield* otherAppStep;
      } else if (roll < 0.97) {
        now += 2 * 3600_000;
        trace.push("hours pass");
      } else {
        now += (1 + rng.int(8)) * 24 * 3600_000;
        trace.push("days pass");
      }
      const v = violation(step, found);
      if (v !== undefined) return v;
      if (step % 80 === 79) {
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
