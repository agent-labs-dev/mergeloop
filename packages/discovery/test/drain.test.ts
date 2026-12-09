// The drain, by example, against GitHub over HTTP under the real `Installations` layer.
// `onlyARepoGithubSaysIsNowAListedOneMoves` ports `only_a_repo_github_says_is_now_a_listed_one_moves`
// from `crates/mergepatrol/src/queue.rs`; the tests that say "differs on purpose" are where the
// Rust is wrong; the rest are not in the Rust suite.
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { Discovered, GONE_GRACE_MS, GONE_RECHECK_MS, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import { backoff, D1_BUDGET, DEFAULTS, RUN_BUDGET, UNIT_D1 } from "../src/drain.ts";
import { Db, exec, T0 } from "./support/db.ts";
import { FAILS, harness, on } from "./support/harness.ts";

const name = (s: string) => Option.getOrThrow(RepoName.parse(s));
const DAY = 24 * 3600_000;
const SMALL = { perPage: 2, maxListingPages: 3, configPerQuery: 2, appPerPage: 2 };

describe("drain", () => {
  // Rust: `only_a_repo_github_says_is_now_a_listed_one_moves`. By id, a rename is the same row
  // under GitHub's name for it. Differs on purpose: the Rust kept `o/gone` and `o/moved-away`
  // live for ever; GitHub's one page, which lacks them, retires them. Installation 2's row of
  // the same name is its own.
  it.effect("onlyARepoGithubSaysIsNowAListedOneMoves", () =>
    Effect.gen(function* () {
      const h = harness();
      const w = yield* Workspaces;
      const o = h.account("o");
      const elsewhere = h.account("elsewhere");
      h.install(o.id, 1);
      h.repo(o.id, "new", { id: 10 });
      h.repo(o.id, "gone", { id: 11, deleted: true });
      h.repo(elsewhere.id, "repo", { id: 12 });
      for (const [id, n] of [
        [10, "o/a-renamed"],
        [11, "o/gone"],
        [12, "o/moved-away"],
      ] as const) {
        yield* w.setEnabled(1, { repoId: id, name: name(n) }, Option.some(true), T0);
      }
      yield* w.setEnabled(2, { repoId: 20, name: name("o/a-renamed") }, Option.some(true), T0);
      yield* h.ask(1);
      const drained = yield* h.drain();
      expect(drained.written).toBe(1);
      expect(yield* h.live()).toEqual(["1/10 o/new +config", "2/20 o/a-renamed"]);
      expect(yield* h.gone()).toEqual(["1/11", "1/12"]);
      expect(Option.flatMap(yield* w.repoState(1, 10), (s) => s.enabled)).toEqual(
        Option.some(true),
      );
      expect(h.kinds()).toEqual(["installation", "listing", "graphql"]);
    }).pipe(Effect.provide(Db)),
  );

  // Differs on purpose: the Rust never retired a deleted repository, and a stale push brought it
  // back. The push's ask reads the repository by its row's name: 404; the installation's one
  // page lacks it.
  it.effect("aStalePushCannotBringADeletedRepositoryBack", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      const r = h.repo(o.id, "a");
      yield* h.ask(1);
      yield* h.drain();
      expect(yield* h.live()).toEqual(["1/1 o/a +config"]);
      r.deleted = true;
      yield* h.ask(1, r.id);
      const drained = yield* h.drain();
      expect([drained.escalated, drained.written]).toEqual([1, 1]);
      expect(yield* h.live()).toEqual([]);
      expect(yield* h.gone()).toEqual(["1/1"]);
      expect(h.kinds()).toEqual(["repo", "installation", "listing"]);
      yield* h.ask(1, r.id);
      yield* h.drain();
      expect(yield* h.live()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  // Differs on purpose: the Rust kept only repositories with the config file (or enabled). Every
  // repository of the listing is a row, with its visibility; `Workspaces.reposOn` reads the ones
  // whose queues run.
  it.effect("everyRepositoryOfTheListingIsARowWithItsVisibility", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a", { config: false, private: false });
      h.repo(o.id, "b");
      yield* h.ask(1);
      yield* h.drain();
      expect(
        yield* exec("SELECT repo_id AS r, private AS p, has_config AS c FROM repos ORDER BY 1"),
      ).toEqual([
        { r: 1, p: 0, c: 0 },
        { r: 2, p: 1, c: 1 },
      ]);
      const on = yield* Workspaces.use((w) => w.reposOn(100, Option.none()));
      expect(on.rows.map((s) => s.repoId)).toEqual([2]);
    }).pipe(Effect.provide(Db)),
  );

  // Item 2: by the name its row holds, through what GitHub documents; a rename followed.
  it.effect("aRepositorysAskIsOneReadByItsRowsNameFollowingARename", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      const r = h.repo(o.id, "a", { config: false });
      yield* h.ask(1);
      yield* h.drain();
      h.world.formerNames.set("o/a", r.id);
      r.name = "b";
      r.config = true;
      yield* h.ask(1, r.id);
      const drained = yield* h.drain();
      expect(drained.written).toBe(1);
      expect(h.kinds()).toEqual(["repo", "repo", "owner", "graphql"]);
      expect(h.state.ledger.seen.map((s) => s.path).filter((p) => !p.includes("token"))).toEqual([
        "/repos/o/a",
        "/repositories/1",
        "/repos/o/b/installation",
        "/graphql",
      ]);
      expect(yield* h.live()).toEqual(["1/1 o/b +config"]);
      expect(yield* h.asks()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  // Item 2: an id that is not the one asked for, or no row, asks for the installation.
  it.effect("aNameThatAnswersForAnotherRepositoryOrNoRowAsksForTheInstallation", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      const old = h.repo(o.id, "a");
      yield* h.ask(1);
      yield* h.drain();
      old.deleted = true;
      h.repo(o.id, "a");
      yield* h.ask(1, old.id);
      const drained = yield* h.drain();
      expect(drained.escalated).toBe(1);
      expect(h.kinds()).toEqual(["repo", "installation", "listing", "graphql"]);
      expect(yield* h.live()).toEqual(["1/2 o/a +config"]);
      // No row of it here: the installation's listing decides.
      yield* h.ask(1, 99);
      const none = yield* h.drain({}, {}, T0 + 1);
      expect(none.escalated).toBe(1);
      expect(h.kinds()).toEqual(["installation", "listing", "graphql"]);
    }).pipe(Effect.provide(Db)),
  );

  // Tenancy: a public repository answers any installation's token; only GitHub, as the App,
  // saying which installation has it lets one repository's read write it.
  it.effect("aPublicRepositoryOfAnotherInstallationIsNotWrittenUnderTheOneAsked", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      const p = h.account("p");
      h.install(o.id, 1);
      h.install(p.id, 2);
      const r = h.repo(o.id, "x", { private: false });
      yield* h.ask(1);
      yield* h.drain();
      // It moves to `p`; a stale delivery asks installation 1 for it.
      h.world.formerNames.set("o/x", r.id);
      r.account = p.id;
      yield* h.ask(1, r.id);
      yield* h.drain();
      expect(h.kinds().slice(0, 4)).toEqual(["repo", "repo", "owner", "installation"]);
      expect(yield* h.live()).toEqual([]);
      expect(yield* h.gone()).toEqual(["1/1"]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aTransferMovesTheRowAndRenamedTwiceKeepsOne", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      const p = h.account("p");
      h.install(o.id, 1);
      h.install(p.id, 2);
      const r = h.repo(o.id, "a");
      yield* h.ask(1);
      yield* h.ask(2);
      yield* h.drain();
      r.name = "b";
      r.name = "c";
      r.account = p.id;
      // Only the new installation's delivery arrives.
      yield* h.ask(2);
      yield* h.drain();
      expect(yield* h.live()).toEqual(["2/1 p/c +config"]);
      expect(yield* h.gone()).toEqual(["1/1"]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aRepositoryDeletedAndMadeAgainUnderItsNameIsANewRow", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      const old = h.repo(o.id, "a");
      yield* h.ask(1);
      yield* h.drain();
      old.deleted = true;
      h.repo(o.id, "a", { config: false });
      yield* h.ask(1);
      yield* h.drain();
      expect(yield* h.live()).toEqual(["1/2 o/a"]);
      expect(yield* h.gone()).toEqual(["1/1"]);
    }).pipe(Effect.provide(Db)),
  );

  // Item 1: GitHub's 404 retires and deletes nothing; a second, a grace later, deletes.
  it.effect("aGoneInstallationIsRetiredAtOnceAndForgottenAfterTheGrace", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      const i = h.install(o.id, 1);
      h.repo(o.id, "a");
      yield* h.ask(1);
      yield* h.drain();
      yield* h.secret(1);
      i.deleted = true;
      yield* h.ask(1);
      const first = yield* h.drain();
      expect([first.retired, first.forgotten]).toEqual([1, 0]);
      expect(yield* h.live()).toEqual([]);
      expect(yield* h.secrets()).toEqual(["installation:1"]);
      // It asks for itself again within the hour, then less often; through the grace each
      // answer retires again, and nothing is deleted.
      expect(yield* exec("SELECT due_at FROM reread_asks")).toEqual([
        { due_at: T0 + GONE_RECHECK_MS },
      ]);
      const early = yield* h.follow(T0 + GONE_GRACE_MS - 1);
      expect(early.forgotten).toBe(0);
      expect(early.runs).toBeLessThan(40);
      expect(yield* h.secrets()).toEqual(["installation:1"]);
      const later = yield* h.follow(T0 + GONE_GRACE_MS + DAY);
      expect(later.forgotten).toBe(1);
      expect(yield* h.secrets()).toEqual([]);
      expect(yield* exec("SELECT * FROM workspaces")).toEqual([]);
      expect(yield* h.asks()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aSightingWithinTheGraceBringsItBack", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a");
      yield* h.ask(1);
      yield* h.drain();
      yield* h.secret(1);
      // A moment's 404: retired, and read again within the hour.
      yield* h.ask(1);
      yield* h.drain(on("installation", { status: 404 }));
      expect(yield* h.live()).toEqual([]);
      yield* h.drain({}, {}, T0 + GONE_RECHECK_MS);
      expect(yield* h.live()).toEqual(["1/1 o/a +config"]);
      const after = yield* h.drain({}, {}, T0 + GONE_GRACE_MS);
      expect(after.forgotten).toBe(0);
      expect(yield* h.secrets()).toEqual(["installation:1"]);
    }).pipe(Effect.provide(Db)),
  );

  // Item 1: the App must be the App.
  it.effect("aRunAsAnotherAppDoesNothingAndFailsLoudly", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a");
      yield* h.ask(1);
      yield* h.drain();
      yield* h.secret(1);
      const before = yield* exec("SELECT * FROM repos");
      yield* h.ask(1);
      const e = yield* Effect.flip(h.drain({}, {}, T0 + 1, undefined, 43));
      expect(e.reason).toContain("discovery's App is GitHub App 42");
      expect(h.state.ledger.seen).toEqual([]);
      const scanned = yield* Effect.flip(h.scan({}, 100, T0 + 2, 43));
      expect(scanned._tag).toBe("ScanFailed");
      expect(yield* exec("SELECT * FROM repos")).toEqual(before);
      expect(yield* h.secrets()).toEqual(["installation:1"]);
      expect(yield* h.asks()).toEqual(["1/0"]);
    }).pipe(Effect.provide(Db)),
  );

  // Each neighbour of the 404 retires nothing: a 5xx, a 403, a 401 twice, a rate limit, a spent
  // budget, a suspended installation, a token GitHub will not mint.
  it.effect("noOtherAnswerRetiresOrForgetsAnInstallation", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      const i = h.install(o.id, 1);
      h.repo(o.id, "a");
      yield* h.ask(1);
      yield* h.drain();
      yield* h.secret(1);
      const kept = Effect.gen(function* () {
        expect(yield* h.secrets()).toEqual(["installation:1"]);
        expect(yield* exec("SELECT account FROM workspaces")).toEqual([{ account: "o" }]);
        expect(yield* h.live()).toEqual(["1/1 o/a +config"]);
      });
      let now = T0;
      const next = () => {
        now += 2 * 3600_000;
        return now;
      };
      yield* h.ask(1);
      for (const fault of [FAILS, { status: 403 }, { status: 401 }, { status: 410 }]) {
        const failed = yield* h.drain(on("installation", fault), {}, next());
        expect(failed.retried).toBe(1);
        yield* kept;
      }
      const limited = yield* h.drain(
        on("installation", { status: 429, headers: { "retry-after": "60" } }),
        {},
        next(),
      );
      expect(Option.isSome(limited.rateLimitedUntil)).toBe(true);
      yield* kept;
      const spent = yield* h.drain({}, { budget: 0 }, next());
      expect(spent.retried).toBe(1);
      yield* kept;
      // The token refused: a try, nothing retired.
      yield* h.drain(on("mint", { status: 403 }), {}, next());
      yield* kept;
      i.suspended = true;
      const suspended = yield* h.drain({}, {}, next());
      expect(suspended.written).toBe(1);
      yield* kept;
      expect(yield* h.asks()).toEqual([]);
      // A repository's ask of a suspended installation: a try, nothing retired.
      yield* h.ask(1, 1, now);
      yield* h.drain({}, {}, next());
      yield* kept;
    }).pipe(Effect.provide(Db)),
  );

  // Item 6: a listing of several pages that lacks a live repository retires it only once GitHub
  // confirms it gone; one still there is kept, and the listing read again.
  it.effect("aRepositoryMissingFromAListingOfSeveralPagesIsRetiredOnlyWhenConfirmed", () =>
    Effect.gen(function* () {
      const h = harness({ sizes: SMALL });
      const o = h.account("o");
      h.install(o.id, 1);
      const [r1, , r3] = [h.repo(o.id, "a"), h.repo(o.id, "b"), h.repo(o.id, "c")];
      yield* h.ask(1);
      yield* h.drain();
      expect(yield* h.live()).toHaveLength(3);
      // Between the two pages, `a` goes and `d` comes: `c` shifts onto page one, which was read.
      yield* h.ask(1, 0, T0 + 1);
      let moved = false;
      const drained = yield* h.drain(
        {
          after: (r) =>
            Effect.sync(() => {
              if (r.kind === "listing" && !moved) {
                moved = true;
                r1.deleted = true;
                h.repo(o.id, "d");
              }
            }),
        },
        {},
        T0 + 1,
      );
      // The listing showed `a` (page one, before it went) and lacked `c`, which is still the
      // installation's: nothing retired, the listing written, and, no progress made, a try.
      expect(drained.retried).toBe(1);
      expect(yield* h.gone()).toEqual([]);
      expect((yield* h.live()).some((l) => l.startsWith(`1/${r3.id} `))).toBe(true);
      expect(h.kinds()).toContain("owner");
      expect(yield* exec("SELECT due_at, tries FROM reread_asks")).toEqual([
        { due_at: T0 + 1 + backoff(0), tries: 1 },
      ]);
      // Now it lacks `a`, which GitHub confirms gone by its name.
      yield* h.drain({}, {}, T0 + 1 + backoff(0));
      expect(yield* h.gone()).toEqual([`1/${r1.id}`]);
      expect(yield* h.live()).toEqual(["1/2 o/b +config", "1/3 o/c +config", "1/4 o/d +config"]);
      expect(yield* h.asks()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("noMoreThanTheCapAreConfirmedAReadTheRestNextRun", () =>
    Effect.gen(function* () {
      const h = harness({ sizes: SMALL });
      const o = h.account("o");
      h.install(o.id, 1);
      const repos = ["a", "b", "c", "d", "e", "f"].map((n) => h.repo(o.id, n));
      yield* h.ask(1);
      yield* h.drain();
      for (const r of repos.slice(0, 3)) r.deleted = true;
      yield* h.ask(1, 0, T0 + 1);
      yield* h.drain({}, { confirmCap: 2 }, T0 + 1);
      expect(yield* h.gone()).toHaveLength(2);
      yield* h.drain({}, { confirmCap: 2 }, T0 + 2);
      expect(yield* h.gone()).toHaveLength(3);
      expect(yield* h.asks()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aRateLimitEndsTheRunAndTheAskKeepsItsPlace", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a");
      yield* h.ask(1, 0, T0 - 2);
      const before = yield* exec("SELECT * FROM reread_asks ORDER BY 1, 2");
      const drained = yield* h.drain(
        on("listing", { status: 429, headers: { "retry-after": "9" } }),
      );
      expect(Option.isSome(drained.rateLimitedUntil)).toBe(true);
      expect(drained.more).toBe(true);
      expect(yield* exec("SELECT * FROM reread_asks ORDER BY 1, 2")).toEqual(before);
      expect(yield* exec("SELECT held_until FROM reread_runs")).toEqual([{ held_until: 0 }]);
    }).pipe(Effect.provide(Db)),
  );

  // Invariant 6: many asks for one repository while it is pending are one read: a repository
  // read, not its installation's.
  it.effect("manyAsksForOneRepositoryAreOneRepositoryRead", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a");
      yield* h.ask(1, 0, T0 - 100);
      yield* h.drain({}, {}, T0 - 100);
      for (let n = 0; n < 50; n++) yield* h.ask(1, 1, T0 - 50 + n);
      const drained = yield* h.drain();
      expect(h.kinds()).toEqual(["repo", "owner", "graphql"]);
      expect(drained.requests).toBe(4);
      expect(drained.written).toBe(1);
      expect(yield* h.asks()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("anInstallationsReadAnswersItsRepositoriesAsks", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a");
      h.repo(o.id, "b");
      yield* h.ask(1, 1);
      yield* h.ask(1, 2);
      yield* h.ask(1);
      const drained = yield* h.drain();
      expect(drained.written).toBe(1);
      expect(h.kinds()).toEqual(["installation", "listing", "graphql"]);
      expect(yield* h.asks()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  // Item 3, review repro 2: a failing installation waits behind the others, alone; the asks it
  // carried are served by their own reads, in the same run.
  it.effect("aFailingInstallationWaitsItsTurnAndHoldsBackNone", () =>
    Effect.gen(function* () {
      const h = harness();
      for (let n = 1; n <= 3; n++) {
        const a = h.account(`o${n}`);
        h.install(a.id, n);
        h.repo(a.id, "a", { id: n });
        yield* h.ask(n, 0, T0 - 10 + n);
      }
      yield* h.drain({}, {}, T0 - 5);
      h.inst(1).brokenListing = true;
      yield* h.ask(1, 0, T0 - 3);
      yield* h.ask(1, 1, T0 - 2);
      yield* h.ask(2, 0, T0 - 1);
      const first = yield* h.drain();
      expect([first.retried, first.written]).toEqual([1, 2]);
      expect(yield* h.asks()).toEqual(["1/0 tries 1"]);
      // Not before its time; then a try more, waiting longer.
      const early = yield* h.drain({}, {}, T0 + backoff(0) - 1);
      expect(early.retried + early.written).toBe(0);
      yield* h.drain({}, {}, T0 + backoff(0));
      expect(yield* exec("SELECT tries, due_at FROM reread_asks")).toEqual([
        { tries: 2, due_at: T0 + backoff(0) + backoff(1) },
      ]);
      expect(backoff(0)).toBe(60_000);
      expect(backoff(6)).toBe(3_600_000);
      expect(backoff(60)).toBe(3_600_000);
    }).pipe(Effect.provide(Db)),
  );

  // Item 3: an installation too large to read says so, with its size, and costs only itself.
  it.effect("anInstallationTooLargeToReadIsReportedAndTriedAgainLater", () =>
    Effect.gen(function* () {
      const h = harness({ sizes: SMALL });
      const big = h.account("big");
      h.install(big.id, 1);
      for (const n of ["a", "b", "c", "d", "e", "f", "g"]) h.repo(big.id, n);
      const small = h.account("small");
      h.install(small.id, 2);
      h.repo(small.id, "a", { id: 100 });
      yield* h.ask(1, 0, T0 - 2);
      yield* h.ask(2, 0, T0 - 1);
      const drained = yield* h.drain();
      expect(drained.tooLarge).toEqual([{ installationId: 1, total: 7 }]);
      expect([drained.retried, drained.written]).toEqual([1, 1]);
      expect(yield* h.live()).toEqual(["2/100 small/a +config"]);
      expect(yield* h.asks()).toEqual(["1/0 tries 1"]);
    }).pipe(Effect.provide(Db)),
  );

  // Item 3: a unit that had the whole budget and could not finish waits; it does not stand
  // before the others every run.
  it.effect("aReadTooCostlyForARunWaitsBehindTheOthers", () =>
    Effect.gen(function* () {
      const h = harness();
      for (let n = 1; n <= 2; n++) {
        const a = h.account(`o${n}`);
        h.install(a.id, n);
        h.repo(a.id, "a", { id: n });
        yield* h.ask(n, 0, T0 - 3 + n);
      }
      const first = yield* h.drain({}, { budget: 2 });
      expect(first.retried).toBe(1);
      expect(first.requests).toBeLessThanOrEqual(2);
      const second = yield* h.drain({}, { budget: 2 }, T0 + 1);
      // The other's turn first.
      expect(h.state.ledger.seen[0]?.path).toBe("/app/installations/2");
      expect(second.requests).toBeLessThanOrEqual(2);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aRunSpendsAtMostItsBudgetsAndLeavesTheRest", () =>
    Effect.gen(function* () {
      const h = harness();
      for (let n = 1; n <= 30; n++) {
        const a = h.account(`o${n}`);
        h.install(a.id, n);
        h.repo(a.id, "a", { id: n });
        yield* h.ask(n, 0, T0 - 100 + n);
      }
      const byGitHub = yield* h.drain({}, { budget: 13 });
      expect(byGitHub.requests).toBeLessThanOrEqual(13);
      expect(byGitHub.written).toBe(3);
      expect(byGitHub.budgetSpent && byGitHub.more).toBe(true);
      // Its hold, a `due`, two units of two calls, and room for a third's four: no more.
      const byD1 = yield* h.drain({}, { d1Budget: 2 + 2 * 2 + UNIT_D1 - 1 }, T0 + 1);
      expect(byD1.d1Calls).toBeLessThanOrEqual(2 + 2 * 2 + UNIT_D1 - 1);
      expect(byD1.written).toBe(2);
      const rest = yield* h.drain({}, {}, T0 + 2);
      expect(rest.written).toBe(25);
      expect(rest.d1Calls).toBeLessThanOrEqual(D1_BUDGET);
      expect(rest.more).toBe(false);
      expect(yield* h.asks()).toEqual([]);
      expect(RUN_BUDGET + D1_BUDGET).toBeLessThanOrEqual(500);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aRunCallsDueOnlyWithRoomForAUnitAfterIt", () =>
    Effect.gen(function* () {
      const h = harness();
      for (let n = 1; n <= 3; n++) {
        const a = h.account(`o${n}`);
        h.install(a.id, n);
        yield* h.ask(n, 0, T0 - 100 + n);
      }
      // Its hold, a `due`, two units of two, and room for neither another `due` and a unit.
      const budget = 2 + 2 * 2 + UNIT_D1;
      const drained = yield* h.drain({}, { d1Budget: budget, unitsPerCall: 2 });
      expect(drained.written).toBe(2);
      expect(drained.d1Calls).toBe(2 + 2 * 2 + 1);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aRunHeldByAnotherDoesNothingAndAHoldThatEndedIsTaken", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      yield* h.ask(1);
      yield* Discovered.use((d) => d.hold("other", 42, T0, T0 + 1000));
      const held = yield* h.drain();
      expect(held.held).toBe(true);
      expect(held.more).toBe(false);
      expect(h.kinds()).toEqual([]);
      expect(yield* h.asks()).toEqual(["1/0"]);
      const after = yield* h.drain({}, {}, T0 + 1000);
      expect(after.held).toBe(false);
      expect(after.written).toBe(1);
    }).pipe(Effect.provide(Db)),
  );

  // Item 4: a second run at the same moment, and a run that outlives its hold.
  it.effect("aSecondRunFindsTheFirstHoldingAndARunThatOutlivedItsHoldWritesNothing", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      const r = h.repo(o.id, "a");
      yield* h.ask(1);
      const inner: Array<boolean> = [];
      const context = yield* Effect.context<Discovered | SqlClient.SqlClient>();
      const second = (at: number) =>
        Effect.provide(h.drain({}, { holder: `inner-${at}` }, at), context).pipe(Effect.orDie);
      yield* h.drain({
        after: (req) =>
          req.kind === "installation"
            ? Effect.map(second(T0), (d) => {
                inner.push(d.held);
              })
            : Effect.void,
      });
      expect(inner).toEqual([true]);
      // The outer read the repository with the config file; the file goes; a run past the
      // outer's hold reads that and writes it; the outer's write then does not happen.
      yield* h.ask(1, 0, T0 + 1);
      let done = false;
      const outer = yield* Effect.flip(
        h.drain(
          {
            after: (req) => {
              if (req.kind !== "graphql" || done) return Effect.void;
              done = true;
              r.config = false;
              return Effect.asVoid(second(T0 + 1 + DEFAULTS.holdMs));
            },
          },
          {},
          T0 + 1,
        ),
      );
      expect(outer.reason).toContain("no longer holds");
      expect(yield* h.live()).toEqual(["1/1 o/a"]);
    }).pipe(Effect.provide(Db)),
  );

  // Blocker 3: the store refusing a unit's write is that unit's try; the run goes on. One that
  // cannot even count the try ends the run, and lets it go.
  it.effect("aWriteTheStoreRefusesIsItsUnitsTryAndAStoreThatFailsEndsTheRun", () =>
    Effect.gen(function* () {
      const h = harness();
      for (let n = 1; n <= 2; n++) h.install(h.account(`o${n}`).id, n);
      yield* h.ask(1, 0, T0 - 2);
      yield* h.ask(2, 0, T0 - 1);
      yield* exec("DROP TABLE reread_listing");
      const drained = yield* h.drain();
      expect(drained.retried).toBe(2);
      expect(yield* h.asks()).toEqual(["1/0 tries 1", "2/0 tries 1"]);
      yield* exec("DROP TABLE reread_asks");
      yield* exec("CREATE TABLE reread_asks (installation INTEGER)");
      yield* exec("INSERT INTO reread_asks VALUES (1)");
      const e = yield* Effect.flip(h.drain({}, {}, T0 + 1));
      expect(e._tag).toBe("DrainFailed");
      expect(yield* exec("SELECT holder, held_until FROM reread_runs")).toEqual([
        { holder: "", held_until: 0 },
      ]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aGoneInstallationsForgettingGoesInChunksWithinItsBudget", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.secret(1);
      yield* exec(
        "INSERT INTO workspace_settings (installation_id, kind, settings, updated_at) VALUES (1, 'review', '{}', 0), (1, 'build', '{}', 0)",
      );
      yield* h.ask(1);
      yield* h.follow(T0 + GONE_GRACE_MS - 1);
      const due = yield* exec("SELECT due_at AS at FROM reread_asks");
      const at = Number(due[0]?.at);
      // Its hold, a `due`, `markGone`, one `forget`, and its release: room for no more.
      const short = yield* h.drain({}, { d1Budget: 2 + 3, forgetLimit: 1 }, at);
      expect(short.d1Calls).toBeLessThanOrEqual(2 + 3);
      expect(short.forgotten).toBe(0);
      expect(yield* h.asks()).toEqual(["1/0"]);
      const rest = yield* h.drain({}, { forgetLimit: 1 }, at + 1);
      expect(rest.forgotten).toBe(1);
      expect(yield* h.secrets()).toEqual([]);
      expect(yield* exec("SELECT count(*) AS n FROM workspace_settings")).toEqual([{ n: 0 }]);
    }).pipe(Effect.provide(Db)),
  );

  // Item 2: one node GraphQL will not show keeps what its row had, and does not fail the rest.
  it.effect("aRepositoryGraphqlWillNotShowKeepsItsConfigAndTheRestAreWritten", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      const a = h.repo(o.id, "a");
      h.repo(o.id, "b", { config: false });
      yield* h.ask(1);
      yield* h.drain();
      a.forbidden = true;
      a.config = false;
      h.repoOf(2).config = true;
      yield* h.ask(1, 0, T0 + 1);
      yield* h.drain({}, {}, T0 + 1);
      expect(yield* h.live()).toEqual(["1/1 o/a +config", "1/2 o/b +config"]);
    }).pipe(Effect.provide(Db)),
  );

  // A repository gone between its read and its config file's: the installation decides.
  it.effect("aRepositoryGitHubCannotShowByItsNodeAsksForTheInstallation", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      const r = h.repo(o.id, "a");
      yield* h.ask(1);
      yield* h.drain();
      yield* h.ask(1, r.id);
      const drained = yield* h.drain({
        after: (req) =>
          Effect.sync(() => {
            if (req.kind === "owner") r.deleted = true;
          }),
      });
      expect([drained.escalated, drained.written]).toEqual([1, 1]);
      expect(yield* h.live()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  // A failure of a repository's read is a try of its own; GitHub's 404 asks for the installation.
  it.effect("aRepositoryReadThatFailsIsATryNotAnInstallationRead", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a");
      yield* h.ask(1);
      yield* h.drain();
      let now = T0;
      for (const kind of ["repo", "owner", "graphql"] as const) {
        now += 2 * 3600_000;
        yield* h.ask(1, 1, now);
        const drained = yield* h.drain(on(kind, FAILS), {}, now);
        expect([drained.retried, drained.escalated], kind).toEqual([1, 0]);
        expect(h.kinds()).not.toContain("listing");
        now += 2 * 3600_000;
        yield* h.drain({}, {}, now);
        expect(yield* h.asks()).toEqual([]);
      }
      now += 2 * 3600_000;
      yield* h.ask(1, 1, now);
      const nf = yield* h.drain(on("owner", { status: 404 }), {}, now);
      expect(nf.escalated).toBe(1);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aRateLimitOnARepositorysReadEndsTheRunAndKeepsTheAsk", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a");
      yield* h.ask(1);
      yield* h.drain();
      yield* h.ask(1, 1);
      const drained = yield* h.drain(on("repo", { status: 429, headers: { "retry-after": "9" } }));
      expect(Option.isSome(drained.rateLimitedUntil)).toBe(true);
      expect(h.kinds()).toEqual(["repo"]);
      expect(yield* h.asks()).toEqual(["1/1"]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("anAskAgainInFlightIsServedByTheNextRunNotThisOne", () =>
    Effect.gen(function* () {
      const h = harness();
      const d = yield* Discovered;
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a");
      yield* h.ask(1, 1);
      yield* h.ask(1);
      yield* h.drain({
        after: (req) =>
          req.kind === "installation"
            ? Effect.orDie(d.ask([{ installationId: 1, repoId: 1 }], T0))
            : Effect.void,
      });
      expect(h.kinds()).toEqual(["installation", "listing", "graphql"]);
      expect(yield* h.asks()).toEqual(["1/1"]);
      yield* h.drain({}, {}, T0 + 1);
      expect(yield* h.asks()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aRunsSizesPastWhatTheStoreTakesAreRefused", () =>
    Effect.gen(function* () {
      const h = harness();
      expect((yield* Effect.flip(h.drain({}, { unitsPerCall: 0 })))._tag).toBe("DrainFailed");
      expect((yield* Effect.flip(h.drain({}, { unitsPerCall: 101 })))._tag).toBe("DrainFailed");
      expect((yield* Effect.flip(h.drain({}, { covered: -1 })))._tag).toBe("DrainFailed");
      expect((yield* Effect.flip(h.drain({}, { covered: 1000 }))).reason).toContain(
        "past what the store takes",
      );
      yield* h.drain({}, { unitsPerCall: 100, covered: 999 });
    }).pipe(Effect.provide(Db)),
  );

  // From the mutation pass: a second failure of a repository's read asks for its installation,
  // and a budget spent on one is a try, never an installation read.
  it.effect("aRepositoryReadFailingTwiceAsksForItsInstallation", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a");
      yield* h.ask(1);
      yield* h.drain();
      let now = T0;
      for (const kind of ["owner", "graphql"] as const) {
        now += 2 * 3600_000;
        yield* h.ask(1, 1, now);
        const first = yield* h.drain(on(kind, FAILS), {}, now);
        expect(first.retried, kind).toBe(1);
        now += 2 * 3600_000;
        const second = yield* h.drain(on(kind, FAILS), {}, now);
        expect([second.retried, second.escalated], kind).toEqual([0, 1]);
        now += 2 * 3600_000;
        yield* h.drain({}, {}, now);
      }
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aBudgetSpentOnARepositorysReadIsATry", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a");
      yield* h.ask(1);
      yield* h.drain();
      yield* h.ask(1, 1, T0 + 1);
      const drained = yield* h.drain({}, { budget: 2 }, T0 + 1);
      expect([drained.retried, drained.escalated]).toEqual([1, 0]);
      expect(yield* h.asks()).toEqual(["1/1 tries 1"]);
    }).pipe(Effect.provide(Db)),
  );
});
