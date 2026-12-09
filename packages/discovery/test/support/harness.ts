// A world set by hand, GitHub over HTTP from it under the real `Installations` layer, and the
// drain and scan run against it at the model's time: for the example tests, which say exactly
// what they set up.
import {
  INSTALLATIONS_DEFAULTS,
  Installations,
  type InstallationsOptions,
} from "@mergeloop/github";
import { Discovered } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DEFAULTS, type DrainOptions, drainWith, SERVE, type Serve } from "../../src/drain.ts";
import { scanWith } from "../../src/scan.ts";
import {
  appLayer,
  type Fault,
  githubHttp,
  type Kind,
  type Ledger,
  modelClock,
  newLedger,
  type Plan,
} from "../model/github.ts";
import { APP_ID, type Inst, type Repo, Rng, World } from "../model/world.ts";
import { exec, T0 } from "./db.ts";

/** A plan that answers the first request of `kind` (or each, with `every`) with `fault`. */
export const on = (kind: Kind, fault: Fault, every = false): Plan => {
  let done = false;
  return {
    at: (r) => {
      if (r.kind !== kind || (done && !every)) return undefined;
      done = true;
      return fault;
    },
  };
};

/** A 5xx for all five attempts of a call. */
export const FAILS: Fault = { status: 502, times: 5 };

export const harness = (
  options: {
    readonly sizes?: InstallationsOptions;
    readonly appId?: number;
    /** Leave discovery's App unclaimed, for a first run to confirm. Claimed as App 42 if not. */
    readonly unclaimed?: boolean;
  } = {},
) => {
  const world = new World(new Rng(1));
  const state: { ledger: Ledger; plan: Plan } = { ledger: newLedger(), plan: {} };
  const http = githubHttp(world, state);
  const layerFor = (appId: number) =>
    Installations.layerWith(options.sizes ?? INSTALLATIONS_DEFAULTS).pipe(
      Layer.provide(appLayer(http, appId)),
      Layer.provide(http),
    );
  const gh = layerFor(options.appId ?? APP_ID);
  let nextRepo = 1;

  const account = (login: string) => {
    const a = { id: world.accounts.length + 1, login };
    world.accounts.push(a);
    return a;
  };
  const install = (accountId: number, id: number, over: Partial<Inst> = {}): Inst => {
    const i: Inst = {
      id,
      account: accountId,
      deleted: false,
      suspended: false,
      all: true,
      selected: new Set(),
      ...over,
    };
    world.insts.push(i);
    return i;
  };
  const repo = (accountId: number, name: string, over: Partial<Repo> = {}): Repo => {
    const r: Repo = {
      id: over.id ?? nextRepo++,
      account: accountId,
      name,
      private: true,
      config: true,
      deleted: false,
      ...over,
    };
    world.repos.push(r);
    return r;
  };

  /** Discovery's App, as an earlier run confirmed it, unless the test leaves it unclaimed. */
  const claimed =
    options.unclaimed === true
      ? Effect.void
      : Effect.asVoid(exec("INSERT OR IGNORE INTO reread_app (id, app_id) VALUES (1, ?)", APP_ID));

  const clocked = <A, E, R>(self: Effect.Effect<A, E, R>, now: number) =>
    Effect.provideService(
      self,
      Clock.Clock,
      modelClock(() => now),
    );

  /** One drain at `now`, under `plan`, as `appId`. */
  const drain = (
    plan: Plan = {},
    over: Partial<DrainOptions> = {},
    now = T0,
    serve: Serve = SERVE,
    appId?: number,
  ) =>
    Effect.gen(function* () {
      yield* claimed;
      state.ledger = newLedger();
      state.plan = plan;
      return yield* clocked(
        Effect.provide(
          drainWith(now, { ...DEFAULTS, holder: `run-${now}`, ...over }, serve),
          appId === undefined ? gh : layerFor(appId),
        ),
        now,
      );
    });

  const scan = (plan: Plan = {}, budget = 100, now = T0, appId?: number) =>
    Effect.gen(function* () {
      yield* claimed;
      state.ledger = newLedger();
      state.plan = plan;
      return yield* clocked(
        Effect.provide(
          scanWith(now, { budget, pages: 50, holder: `scan-${now}` }),
          appId === undefined ? gh : layerFor(appId),
        ),
        now,
      );
    });

  /**
   * Drains at each time an ask comes due, up to `until`, as discovery's cron would: what the runs
   * did, summed, and when the last ran.
   */
  const follow = (until: number, over: Partial<DrainOptions> = {}) =>
    Effect.gen(function* () {
      const sum = { written: 0, retired: 0, forgotten: 0, runs: 0, last: 0 };
      while (true) {
        const next = yield* exec("SELECT min(due_at) AS at FROM reread_asks");
        const at = next[0]?.at;
        if (typeof at !== "number" || at > until) return sum;
        const d = yield* drain({}, over, at);
        sum.written += d.written;
        sum.retired += d.retired;
        sum.forgotten += d.forgotten;
        sum.runs++;
        sum.last = at;
      }
    });

  const ask = (installationId: number, repoId = 0, now = T0) =>
    Discovered.use((d) => d.ask([{ installationId, repoId }], now));

  /** Live rows as `installation/id name`, sorted. */
  const live = () =>
    Effect.map(
      exec(
        "SELECT installation_id AS i, repo_id AS r, name, private, has_config FROM repos WHERE gone_at IS NULL ORDER BY 1, 2",
      ),
      (rows) => rows.map((x) => `${x.i}/${x.r} ${x.name}${x.has_config === 1 ? " +config" : ""}`),
    );

  const gone = () =>
    Effect.map(
      exec(
        "SELECT installation_id AS i, repo_id AS r FROM repos WHERE gone_at IS NOT NULL ORDER BY 1, 2",
      ),
      (rows) => rows.map((x) => `${x.i}/${x.r}`),
    );

  const asks = () =>
    Effect.map(
      exec("SELECT installation AS i, repository AS r, tries FROM reread_asks ORDER BY 1, 2"),
      (rows) => rows.map((x) => `${x.i}/${x.r}${Number(x.tries) > 0 ? ` tries ${x.tries}` : ""}`),
    );

  const secret = (installationId: number) =>
    exec(
      "INSERT INTO secrets (scope, name, nonce, ciphertext, hint, key_id, updated_at) VALUES (?, 'key', x'00', x'00', '', 'k', 0)",
      `installation:${installationId}`,
    );

  const secrets = () =>
    Effect.map(exec("SELECT scope FROM secrets ORDER BY 1"), (rows) =>
      rows.map((r) => String(r.scope)),
    );

  return {
    world,
    state,
    /** The world's installation of `id`, which the test made. */
    inst: (id: number) => {
      const i = world.inst(id);
      if (i === undefined) throw new Error(`no installation ${id}`);
      return i;
    },
    /** The world's repository of `id`, which the test made. */
    repoOf: (id: number) => {
      const r = world.repo(id);
      if (r === undefined) throw new Error(`no repository ${id}`);
      return r;
    },
    gh,
    account,
    install,
    repo,
    drain,
    follow,
    scan,
    ask,
    live,
    gone,
    asks,
    secret,
    secrets,
    /** The kinds of request the last run sent, but token mints. */
    kinds: () => state.ledger.seen.filter((r) => r.kind !== "mint").map((r) => r.kind),
  };
};
