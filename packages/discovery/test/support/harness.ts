// A world set by hand, the fake GitHub over it, and the drain and scan run against it: for the
// example tests, which say exactly what they set up.
import { Discovered } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { type DrainOptions, drainWith } from "../../src/drain.ts";
import { scanWith } from "../../src/scan.ts";
import { type Faults, fakeGitHub, type Ledger, newLedger } from "../model/fake.ts";
import { type Inst, type Repo, Rng, World } from "../model/world.ts";
import { exec, T0 } from "./db.ts";

export const harness = () => {
  const world = new World(new Rng(1));
  const state: { ledger: Ledger; faults: Faults } = { ledger: newLedger(), faults: {} };
  const gh = fakeGitHub(world, state, () => Effect.succeed([]));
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

  const options = (over: Partial<DrainOptions> = {}): DrainOptions => ({
    budget: 400,
    d1Budget: 100,
    holdMs: 20 * 60_000,
    holder: "run",
    ...over,
  });

  /** One drain at `now`, under `faults`. */
  const drain = (faults: Faults = {}, over: Partial<DrainOptions> = {}, now = T0) =>
    Effect.gen(function* () {
      state.ledger = newLedger();
      state.faults = faults;
      return yield* Effect.provide(drainWith(now, options(over)), gh);
    });

  const scan = (faults: Faults = {}, budget = 100, now = T0) =>
    Effect.gen(function* () {
      state.ledger = newLedger();
      state.faults = faults;
      return yield* Effect.provide(scanWith(now, { budget, pages: 50 }), gh);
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
    gh: Layer.mergeAll(gh),
    account,
    install,
    repo,
    drain,
    scan,
    ask,
    live,
    gone,
    asks,
    secret,
    secrets,
    lines: () => state.ledger.attempts.map((a) => a.kind),
  };
};
