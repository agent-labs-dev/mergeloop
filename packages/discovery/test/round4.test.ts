// Round four of the review: each reproduction as the test that must pass, written first against
// the code it found wrong, on behaviour, through the drain and the records only.
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { StoreError } from "@mergeloop/store/errors";
import { Discovered, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlError from "effect/sql/SqlError";
import { CONFIRM_CAP } from "../src/drain.ts";
import { Db, exec, T0 } from "./support/db.ts";
import { harness, on } from "./support/harness.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SMALL = { perPage: 2, maxListingPages: 3, configPerQuery: 2, appPerPage: 2 };
const name = (s: string) => Option.getOrThrow(RepoName.parse(s));

const goneAt = (id: number) =>
  Effect.map(
    exec("SELECT gone_at FROM installation_states WHERE installation_id = ?", id),
    (rows) => rows[0]?.gone_at ?? null,
  );

const appKept = Effect.map(exec("SELECT app_id FROM reread_app"), (rows) =>
  rows.map((r) => r.app_id),
);

/** A store whose `writeInstallation` of installation 1 fails once with `e`. */
const failingOnce = (e: StoreError) =>
  Effect.gen(function* () {
    const real = yield* Discovered;
    let done = false;
    return Discovered.of({
      ...real,
      writeInstallation: (holder, id, ...rest) => {
        if (id !== 1 || done) return real.writeInstallation(holder, id, ...rest);
        done = true;
        return Effect.fail(e);
      },
    });
  });

const sqlFailure = (message: string) =>
  new StoreError({
    message: "write an installation's read",
    cause: new SqlError.SqlError({
      reason: new SqlError.UnknownError({ cause: new Error(message), message }),
    }),
  });

/** Two installations asked for, the first's write failing once with `e`: the run, and the asks. */
const withFailingWrite = (e: StoreError) =>
  Effect.gen(function* () {
    const h = harness();
    for (let n = 1; n <= 2; n++) h.install(h.account(`o${n}`).id, n);
    yield* h.ask(1, 0, T0 - 2);
    yield* h.ask(2, 0, T0 - 1);
    const store = yield* failingOnce(e);
    const run = yield* Effect.result(h.drain().pipe(Effect.provideService(Discovered, store)));
    return { run, asks: yield* h.asks() };
  });

describe("round four", () => {
  // The decision: this slice deletes nothing.
  it.effect("nothingIsDeletedHoweverLongAnInstallationIsGone", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.secret(9);
      yield* exec(
        "INSERT INTO workspace_settings (installation_id, kind, settings, updated_at) VALUES (9, 'review', '{}', 0)",
      );
      yield* exec(
        "INSERT INTO workspaces (installation_id, account, account_type, avatar_url, updated_at) VALUES (9, 'gone', 'Organization', '', 0)",
      );
      yield* h.ask(9, 0, T0);
      yield* h.follow(T0 + 30 * DAY);
      expect(yield* goneAt(9)).toBe(T0);
      expect(yield* h.secrets()).toEqual(["installation:9"]);
      expect(yield* exec("SELECT count(*) AS n FROM workspace_settings")).toEqual([{ n: 1 }]);
      expect(yield* exec("SELECT count(*) AS n FROM workspaces")).toEqual([{ n: 1 }]);
    }).pipe(Effect.provide(Db)),
  );

  // The invariant: a repository's read that finds its installation, as the App, is a sighting.
  it.effect("aRepositoryReadThatFindsItsInstallationAliveEndsItsGoneAndBringsAllBack", () =>
    Effect.gen(function* () {
      const h = harness();
      const a = h.account("acme");
      h.install(a.id, 100);
      h.repo(a.id, "r1", { id: 1 });
      h.repo(a.id, "r2", { id: 2 });
      yield* h.ask(100, 0, T0);
      yield* h.drain({}, {}, T0);
      yield* h.ask(100, 0, T0 + 1000);
      yield* h.drain(on("installation", { status: 404 }), {}, T0 + 1000);
      expect(yield* h.live()).toEqual([]);
      const at = T0 + 1000 + 60_000;
      yield* h.ask(100, 1, at);
      yield* h.drain({}, {}, at);
      expect(yield* goneAt(100)).toBe(null);
      expect(yield* h.live()).toEqual(["100/1 acme/r1 +config", "100/2 acme/r2 +config"]);
    }).pipe(Effect.provide(Db)),
  );

  // Blocker 1: what a 404 retired is marked so; a row retired otherwise in that millisecond is not.
  it.effect("aRowRetiredForAnotherReasonInTheSameMillisecondStaysRetired", () =>
    Effect.gen(function* () {
      const h = harness();
      const w = yield* Workspaces;
      const a = h.account("acme");
      h.install(a.id, 100);
      h.repo(a.id, "r1", { id: 1 });
      h.repo(a.id, "r2", { id: 2 });
      yield* h.ask(100, 0, T0 - 1000);
      yield* h.drain({}, {}, T0 - 1000);
      yield* w.forget(100, 1, T0);
      yield* h.ask(100, 0, T0);
      yield* h.drain(on("installation", { status: 404 }), {}, T0);
      // Seen alive, its listing failing: only what the 404 retired comes back.
      yield* h.drain(on("listing", { status: 502 }, true), {}, T0 + HOUR);
      expect(yield* h.live()).toEqual(["100/2 acme/r2 +config"]);
    }).pipe(Effect.provide(Db)),
  );

  // Blocker 1: two former rows of one name do not wedge the installation.
  it.effect("twoFormerRowsOfOneNameDoNotWedgeTheInstallation", () =>
    Effect.gen(function* () {
      const h = harness();
      const w = yield* Workspaces;
      const a = h.account("acme");
      h.install(a.id, 100);
      h.repo(a.id, "foo", { id: 2 });
      yield* w.setEnabled(100, { repoId: 1, name: name("acme/foo") }, Option.some(true), T0 - 1000);
      yield* w.setEnabled(100, { repoId: 2, name: name("acme/foo") }, Option.some(true), T0);
      yield* h.ask(100, 0, T0);
      yield* h.drain(on("installation", { status: 404 }), {}, T0);
      const d = yield* h.drain({}, {}, T0 + HOUR);
      expect(d.written).toBe(1);
      expect(yield* h.live()).toEqual(["100/2 acme/foo +config"]);
    }).pipe(Effect.provide(Db)),
  );

  // Blocker 2: known is installations not gone, newest first.
  it.effect("aFirstRunFindsTheNewestOfMoreThanAThousandKnownInstallations", () =>
    Effect.gen(function* () {
      const h = harness({ unclaimed: true });
      h.install(h.account("new").id, 1001);
      yield* exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1001)
         INSERT INTO workspaces (installation_id, account, account_type, avatar_url, updated_at)
         SELECT i, 'o' || i, 'Organization', '', 0 FROM n`,
      );
      const run = yield* Effect.result(h.drain());
      expect(Result.isSuccess(run)).toBe(true);
      expect(yield* appKept).toEqual([42]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aFirstRunAfterAnAppResetDoesNotCountGoneInstallationsAsKnown", () =>
    Effect.gen(function* () {
      const h = harness({ unclaimed: true });
      h.install(h.account("b").id, 7);
      yield* h.drain({}, {}, T0 - 1);
      expect(yield* appKept).toEqual([42]);
      yield* h.secret(5);
      yield* h.ask(5, 0, T0);
      yield* h.drain({}, {}, T0);
      expect(yield* goneAt(5)).toBe(T0);
      yield* exec("DELETE FROM reread_app");
      const run = yield* Effect.result(h.drain({}, {}, T0 + 1));
      expect(Result.isSuccess(run)).toBe(true);
      expect(yield* appKept).toEqual([42]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aFirstRunsRefusalSaysWhatClaimsTheAppByHand", () =>
    Effect.gen(function* () {
      const h = harness({ unclaimed: true });
      h.install(h.account("b").id, 7);
      yield* h.secret(5);
      const e = yield* Effect.flip(h.drain());
      expect(e.reason).toContain("INSERT INTO reread_app (id, app_id) VALUES (1, 42)");
      expect(yield* appKept).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  // Blocker 3: three kinds of store failure.
  it.effect("aStoreThatFailsForAMomentEndsTheRunAndCostsNoTry", () =>
    Effect.gen(function* () {
      const { run, asks } = yield* withFailingWrite(
        sqlFailure("D1_ERROR: Network connection lost."),
      );
      expect(Result.isFailure(run)).toBe(true);
      expect(asks).toEqual(["1/0", "2/0"]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aConstraintTheUnitsDataBreaksIsItsTryAndTheRunGoesOn", () =>
    Effect.gen(function* () {
      const { run, asks } = yield* withFailingWrite(
        sqlFailure("UNIQUE constraint failed: repos.installation_id, repos.name"),
      );
      expect(Result.isSuccess(run) && run.success.retried).toBe(1);
      expect(asks).toEqual(["1/0 tries 1"]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aWriteRefusedBeforeItReachesTheDatabaseIsItsTryAndTheRunGoesOn", () =>
    Effect.gen(function* () {
      const { run, asks } = yield* withFailingWrite(
        new StoreError({ message: "a name of 600 bytes passes 512" }),
      );
      expect(Result.isSuccess(run) && run.success.retried).toBe(1);
      expect(asks).toEqual(["1/0 tries 1"]);
    }).pipe(Effect.provide(Db)),
  );

  // Also: a node GraphQL cannot resolve keeps its config in an installation's read too.
  it.effect("aNodeGitHubCannotResolveInAnInstallationsReadKeepsItsConfig", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      const a = h.repo(o.id, "a");
      yield* h.ask(1);
      yield* h.drain();
      a.unresolved = true;
      a.config = false;
      yield* h.ask(1, 0, T0 + 1);
      yield* h.drain({}, {}, T0 + 1);
      expect(yield* h.live()).toEqual(["1/1 o/a +config"]);
    }).pipe(Effect.provide(Db)),
  );

  // Also: a listing without progress backs off its own ask, not the asks it carried.
  it.effect("aListingWithoutProgressBacksOffOnlyItsOwnAsk", () =>
    Effect.gen(function* () {
      const h = harness({ sizes: SMALL });
      const w = yield* Workspaces;
      const o = h.account("o");
      h.install(o.id, 1);
      for (const n of ["b", "c", "d"]) h.repo(o.id, n);
      yield* h.ask(1, 0, T0);
      yield* h.drain({}, {}, T0);
      yield* w.setEnabled(1, { repoId: 50, name: name("o/a") }, Option.some(true), T0);
      yield* h.ask(1, 0, T0 + 1);
      yield* h.ask(1, 50, T0 + 1);
      const blocked = {
        at: (r: { path: string }) => (r.path === "/repos/o/a" ? { status: 451 } : undefined),
      };
      yield* h.drain(blocked, {}, T0 + 1);
      const asks = yield* exec("SELECT repository AS r, tries, due_at FROM reread_asks ORDER BY 1");
      expect(asks.map((a) => [a.r, a.tries])).toEqual([
        [0, 1],
        [50, 0],
      ]);
      expect(Number(asks[0]?.due_at)).toBeGreaterThan(T0 + 2);
      expect(Number(asks[1]?.due_at)).toBe(T0 + 2);
    }).pipe(Effect.provide(Db)),
  );

  // Survivors of round three's mutation pass, each a missing test.
  it.effect("aRateLimitOrASpentBudgetDuringTheFirstRunsCheckStopsItKeepingNothing", () =>
    Effect.gen(function* () {
      const h = harness({ unclaimed: true });
      h.install(h.account("b").id, 5);
      yield* h.secret(5);
      const limited = yield* h.drain(
        on("appPage", { status: 429, headers: { "retry-after": "60" } }),
      );
      expect([Option.isSome(limited.rateLimitedUntil), limited.more]).toEqual([true, true]);
      const spent = yield* h.drain({}, { budget: 0 }, T0 + 1);
      expect([spent.budgetSpent, Option.isNone(spent.rateLimitedUntil)]).toEqual([true, true]);
      const scanLimited = yield* h.scan(
        on("appPage", { status: 429, headers: { "retry-after": "60" } }),
        100,
        T0 + 2,
      );
      expect(Option.isSome(scanLimited.rateLimitedUntil)).toBe(true);
      const scanSpent = yield* h.scan({}, 0, T0 + 3);
      expect([scanSpent.budgetSpent, Option.isNone(scanSpent.rateLimitedUntil)]).toEqual([
        true,
        true,
      ]);
      expect(yield* appKept).toEqual([]);
      // Then, GitHub answering, it is kept.
      yield* h.drain({}, {}, T0 + 4);
      expect(yield* appKept).toEqual([42]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aReadConfirmsAtMostTheDefaultCapOfRowsItsListingLacks", () =>
    Effect.gen(function* () {
      const h = harness({ sizes: SMALL });
      const w = yield* Workspaces;
      const o = h.account("o");
      h.install(o.id, 1);
      for (const n of ["b", "c", "d"]) h.repo(o.id, n);
      for (let n = 0; n <= CONFIRM_CAP; n++) {
        yield* w.setEnabled(1, { repoId: 500 + n, name: name(`o/x${n}`) }, Option.some(true), T0);
      }
      yield* h.ask(1, 0, T0);
      yield* h.drain({}, {}, T0);
      expect(CONFIRM_CAP).toBe(50);
      expect(yield* h.gone()).toHaveLength(CONFIRM_CAP);
    }).pipe(Effect.provide(Db)),
  );

  // A row a listing of several pages lacks, whose repository GitHub, as the App, puts in another
  // installation now: confirmed gone.
  it.effect("aRowWhoseRepositoryIsAnotherInstallationsIsConfirmedGone", () =>
    Effect.gen(function* () {
      const h = harness({ sizes: SMALL });
      const w = yield* Workspaces;
      const o = h.account("o");
      h.install(o.id, 1);
      for (const n of ["b", "c", "d"]) h.repo(o.id, n);
      const p = h.account("p");
      h.install(p.id, 2);
      h.repo(p.id, "x", { id: 77, private: false });
      yield* w.setEnabled(1, { repoId: 77, name: name("p/x") }, Option.some(true), T0);
      yield* h.ask(1, 0, T0);
      yield* h.drain({}, {}, T0);
      expect(yield* h.gone()).toContain("1/77");
    }).pipe(Effect.provide(Db)),
  );

  // A 404 settles the repository asks the installation's ask carried, in the run.
  it.effect("aGoneInstallationsReadSettlesTheAsksItCarried", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.ask(9, 0, T0);
      yield* h.ask(9, 5, T0);
      const d = yield* h.drain({}, {}, T0);
      // Settled with the 404: not served again on its own, as a repository's read.
      expect([d.retired, d.escalated]).toEqual([1, 0]);
      expect(yield* h.asks()).toEqual(["9/0"]);
    }).pipe(Effect.provide(Db)),
  );
});
