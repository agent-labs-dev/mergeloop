// The drain, by example. `onlyARepoGithubSaysIsNowAListedOneMoves` ports
// `only_a_repo_github_says_is_now_a_listed_one_moves` from `crates/mergepatrol/src/queue.rs`; the
// tests that say "differs on purpose" are where the Rust is wrong; the rest are not in the Rust
// suite.
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { Discovered, type Retention, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import {
  backoff,
  D1_BUDGET,
  drainWith,
  FORGET_LIMIT,
  RUN_BUDGET,
  UNIT_D1,
  UNITS_PER_CALL,
} from "../src/drain.ts";
import { Db, exec, T0 } from "./support/db.ts";
import { harness } from "./support/harness.ts";

const name = (s: string) => Option.getOrThrow(RepoName.parse(s));

describe("drain", () => {
  // Rust: `only_a_repo_github_says_is_now_a_listed_one_moves`. By id, a rename is the same row
  // under GitHub's name for it: no asking GitHub what an old name answers now. Differs on purpose:
  // the Rust kept `o/gone` and `o/moved-away` live forever; a whole listing that lacks them
  // retires them. Installation 2's row of the same name is its own.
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
      // The rename kept the row, and what the dashboard set on it.
      expect(Option.flatMap(yield* w.repoState(1, 10), (s) => s.enabled)).toEqual(
        Option.some(true),
      );
      expect(h.lines()).toEqual(["installation", "listing", "configured"]);
    }).pipe(Effect.provide(Db)),
  );

  // Differs on purpose: the Rust never retired a deleted repository, and a stale push brought it
  // back. Here the push's ask reads GitHub, which has no installation for it, and asks for the
  // installation, whose listing lacks it.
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
      // The delete's delivery is lost; a push from before it comes late.
      yield* h.ask(1, r.id);
      const drained = yield* h.drain();
      expect(drained.escalated).toBe(1);
      expect(drained.written).toBe(1);
      expect(yield* h.live()).toEqual([]);
      expect(yield* h.gone()).toEqual(["1/1"]);
      expect(h.lines()).toEqual(["owner", "installation", "listing"]);
      yield* h.ask(1, r.id);
      yield* h.drain();
      expect(yield* h.live()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  // Differs on purpose: the Rust kept only repositories with the config file (or one enabled in
  // the dashboard). A listing writes every repository the installation has, with its visibility,
  // so the records are GitHub's whole answer.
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
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aRepositorysAskIsOneReadAsTheInstallationThatHasIt", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      const r = h.repo(o.id, "a", { config: false });
      yield* h.ask(1, r.id);
      const drained = yield* h.drain();
      expect(drained.written).toBe(1);
      expect(drained.requests).toBe(3);
      expect(h.lines()).toEqual(["owner", "repository", "configured"]);
      expect(yield* h.live()).toEqual(["1/1 o/a"]);
      r.config = true;
      r.name = "b";
      yield* h.ask(1, r.id);
      yield* h.drain();
      expect(yield* h.live()).toEqual(["1/1 o/b +config"]);
      expect(yield* h.asks()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  // Tenancy: a public repository answers any installation's token. Only GitHub, as the App,
  // saying which installation has it lets one repository's read write it.
  it.effect("aPublicRepositoryOfAnotherInstallationIsNotWrittenUnderTheOneAsked", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      const p = h.account("p");
      h.install(o.id, 1);
      h.install(p.id, 2);
      const theirs = h.repo(p.id, "x", { private: false });
      yield* h.ask(2);
      yield* h.drain();
      expect(yield* h.live()).toEqual(["2/1 p/x +config"]);
      // A stale delivery names installation 1.
      yield* h.ask(1, theirs.id);
      yield* h.drain();
      expect(yield* h.live()).toEqual(["2/1 p/x +config"]);
      expect(h.lines()).toEqual(["owner", "installation", "listing"]);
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
      yield* h.ask(2, r.id);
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
      const again = h.repo(o.id, "a", { config: false });
      // The new one's push first: another live row holds its name, so its installation is read.
      yield* h.ask(1, again.id);
      const drained = yield* h.drain();
      expect(drained.escalated).toBe(1);
      expect(yield* h.live()).toEqual(["1/2 o/a"]);
      expect(yield* h.gone()).toEqual(["1/1"]);
    }).pipe(Effect.provide(Db)),
  );

  // "Gone", for an installation: GitHub, asked as the App, answers 404. Then its secrets,
  // settings and account go.
  it.effect("anInstallationIsForgottenWhenGithubSaysItDoesNotExist", () =>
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
      const drained = yield* h.drain();
      expect(drained.forgotten).toBe(1);
      expect(yield* h.secrets()).toEqual([]);
      expect(yield* exec("SELECT * FROM workspaces")).toEqual([]);
      expect(yield* h.live()).toEqual([]);
      expect(yield* h.asks()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  // Each neighbour of that 404 forgets nothing: a 5xx, a 403 or 401 (all `GitHubFailed`), a
  // rate limit, a spent budget, a suspended installation, a token GitHub will not mint.
  it.effect("noOtherAnswerForgetsAnInstallation", () =>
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
      const failed = yield* h.drain({ failAt: 0 }, {}, next());
      expect(failed.retried).toBe(1);
      yield* kept;
      const limited = yield* h.drain({ rateLimitAt: 0 }, {}, next());
      expect(Option.isSome(limited.rateLimitedUntil)).toBe(true);
      yield* kept;
      const spent = yield* h.drain({}, { budget: 0 }, next());
      expect(spent.budgetSpent).toBe(true);
      yield* kept;
      // The listing's token refused (404 for a moment): a try, nothing retired.
      yield* h.drain({ notFoundAt: 1 }, {}, next());
      yield* kept;
      i.suspended = true;
      const suspended = yield* h.drain({}, {}, next());
      expect(suspended.written).toBe(1);
      yield* kept;
      expect(yield* h.asks()).toEqual([]);
      // A repository's ask of a suspended installation asks for it, which stays as it is.
      yield* h.ask(1, 1, now);
      yield* h.drain({}, {}, next());
      yield* kept;
      expect(yield* h.asks()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  // "Gone", for a repository: its installation's whole listing lacks it. No other answer
  // retires it: a 404 of the repository, a moment's 404 of which installation has it, another
  // installation named, a GraphQL node GitHub cannot show.
  it.effect("aRepositoryIsRetiredOnlyByAWholeListingThatLacksIt", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      const i = h.install(o.id, 1, { all: false });
      const r = h.repo(o.id, "a");
      i.selected.add(r.id);
      yield* h.ask(1);
      yield* h.drain();
      let now = T0;
      for (const faults of [
        { notFoundAt: 0 },
        { notFoundAt: 1 },
        { notFoundAt: 2 },
        { failAt: 0 },
      ]) {
        now += 2 * 3600_000;
        yield* h.ask(1, r.id, now);
        // The escalated ask's listing fails too: still nothing retired.
        yield* h.drain({ ...faults, failAt: 3 }, {}, now);
        expect(yield* h.live()).toEqual(["1/1 o/a +config"]);
      }
      now += 2 * 3600_000;
      i.selected.delete(r.id);
      yield* h.ask(1, 0, now);
      yield* h.drain({}, {}, now);
      expect(yield* h.live()).toEqual([]);
      expect(yield* h.gone()).toEqual(["1/1"]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aRateLimitEndsTheRunAndTheAskKeepsItsPlace", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a");
      yield* h.ask(1, 0, T0 - 2);
      yield* h.ask(1, 1, T0 - 1);
      const before = yield* exec("SELECT * FROM reread_asks ORDER BY 1, 2");
      const drained = yield* h.drain({ rateLimitAt: 1 });
      expect(Option.isSome(drained.rateLimitedUntil)).toBe(true);
      expect(drained.more).toBe(true);
      expect(yield* exec("SELECT * FROM reread_asks ORDER BY 1, 2")).toEqual(before);
      expect(yield* exec("SELECT held_until FROM reread_runs")).toEqual([{ held_until: 0 }]);
    }).pipe(Effect.provide(Db)),
  );

  // Invariant 6: many asks for one repository while it is pending are one read.
  it.effect("manyAsksForOneRepositoryAreOneRead", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      h.repo(o.id, "a");
      for (let n = 0; n < 50; n++) yield* h.ask(1, 1, T0 - 50 + n);
      const drained = yield* h.drain();
      expect(drained.requests).toBe(3);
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
      expect(h.lines()).toEqual(["installation", "listing", "configured"]);
      expect(yield* h.asks()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  // Invariant 5: a failing installation waits behind the others; each run serves what its
  // budgets allow and leaves the rest.
  it.effect("aFailingInstallationWaitsItsTurnAndStarvesNone", () =>
    Effect.gen(function* () {
      const h = harness();
      for (let n = 1; n <= 4; n++) {
        const a = h.account(`o${n}`);
        h.install(a.id, n);
        h.repo(a.id, "a");
        yield* h.ask(n, 0, T0 - 10 + n);
      }
      // The first's read fails; the others are served in the same run.
      const first = yield* h.drain({ failAt: 0 });
      expect([first.retried, first.written]).toEqual([1, 3]);
      expect(yield* h.asks()).toEqual(["1/0 tries 1"]);
      // Not before its time, then once more.
      const early = yield* h.drain({}, {}, T0 + backoff(0) - 1);
      expect(early.written).toBe(0);
      const later = yield* h.drain({}, {}, T0 + backoff(0));
      expect(later.written).toBe(1);
      expect(backoff(0)).toBe(60_000);
      expect(backoff(1)).toBe(120_000);
      expect(backoff(6)).toBe(3_600_000);
      expect(backoff(60)).toBe(3_600_000);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aRunSpendsAtMostItsBudgetsAndLeavesTheRest", () =>
    Effect.gen(function* () {
      const h = harness();
      for (let n = 1; n <= 30; n++) {
        const a = h.account(`o${n}`);
        h.install(a.id, n);
        h.repo(a.id, "a");
        yield* h.ask(n, 0, T0 - 100 + n);
      }
      const byGitHub = yield* h.drain({}, { budget: 10 });
      expect(byGitHub.requests).toBeLessThanOrEqual(10);
      expect(byGitHub.written).toBe(3);
      expect(byGitHub.budgetSpent && byGitHub.more).toBe(true);
      const byD1 = yield* h.drain({}, { d1Budget: 2 + UNIT_D1 + 1 }, T0 + 1);
      expect(byD1.d1Calls).toBeLessThanOrEqual(2 + UNIT_D1 + 1);
      // Its hold, a `due`, two units of one call each, and its release.
      expect(byD1.written).toBe(2);
      const rest = yield* h.drain({}, {}, T0 + 2);
      expect(rest.written).toBe(25);
      expect(rest.d1Calls).toBeLessThanOrEqual(D1_BUDGET);
      expect(rest.more).toBe(false);
      expect(yield* h.asks()).toEqual([]);
      expect(RUN_BUDGET).toBeLessThan(1000 - D1_BUDGET);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aRunHeldByAnotherDoesNothingAndAHoldThatEndedIsTaken", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      yield* h.ask(1);
      yield* Discovered.use((d) => d.hold("other", T0, T0 + 1000));
      const held = yield* h.drain();
      expect(held.held).toBe(true);
      expect(h.lines()).toEqual([]);
      expect(yield* h.asks()).toEqual(["1/0"]);
      const after = yield* h.drain({}, {}, T0 + 1000);
      expect(after.held).toBe(false);
      expect(after.written).toBe(1);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aFailureAtD1EndsTheRunAndLetsItGo", () =>
    Effect.gen(function* () {
      const h = harness();
      const o = h.account("o");
      h.install(o.id, 1);
      yield* h.ask(1);
      yield* exec("DROP TABLE reread_listing");
      const e = yield* Effect.flip(h.drain());
      expect(e._tag).toBe("DrainFailed");
      expect(yield* h.asks()).toEqual(["1/0"]);
      expect(yield* exec("SELECT held_until FROM reread_runs")).toEqual([{ held_until: 0 }]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("aGoneInstallationsForgettingStopsWithRoomToSettle", () =>
    Effect.gen(function* () {
      const h = harness();
      yield* h.secret(1);
      yield* h.ask(1);
      // Hold, due, and one call short of the forgetting's three.
      const short = yield* h.drain({}, { d1Budget: 2 + UNIT_D1 - 1 });
      expect(short.forgotten).toBe(0);
      expect(short.d1Calls).toBeLessThanOrEqual(2 + UNIT_D1 - 1);
      expect(yield* h.secrets()).toEqual(["installation:1"]);
      const enough = yield* h.drain({}, { d1Budget: 2 + UNIT_D1 }, T0 + 1);
      expect(enough.forgotten).toBe(1);
      // Its hold, a `due`, the forgetting and the settling, and its release.
      expect(enough.d1Calls).toBe(2 + UNIT_D1);
      expect(yield* h.secrets()).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  // From the mutation pass: each kills a mutant the tests above let live.
  describe("what the mutation pass asked for", () => {
    it.effect("aReadThatKeepsFailingWaitsLongerEachTime", () =>
      Effect.gen(function* () {
        const h = harness();
        h.install(h.account("o").id, 1);
        yield* h.ask(1);
        yield* h.drain({ failAt: 0 });
        expect(yield* exec("SELECT due_at, tries FROM reread_asks")).toEqual([
          { due_at: T0 + backoff(0), tries: 1 },
        ]);
        const at = T0 + backoff(0);
        yield* h.drain({ failAt: 0 }, {}, at);
        expect(yield* exec("SELECT due_at, tries FROM reread_asks")).toEqual([
          { due_at: at + backoff(1), tries: 2 },
        ]);
      }).pipe(Effect.provide(Db)),
    );

    it.effect("aGoneInstallationIsForgottenPastOneCallsRows", () =>
      Effect.gen(function* () {
        const h = harness();
        yield* exec(
          `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < ${FORGET_LIMIT + 1})
           INSERT INTO repos (installation_id, repo_id, name) SELECT 1, x, 'o/r' || x FROM n`,
        );
        yield* h.ask(1);
        // Room for one call of it and no more: it stops there, within its budget.
        const short = yield* h.drain({}, { d1Budget: 2 + UNIT_D1 });
        expect(short.forgotten).toBe(0);
        expect(short.d1Calls).toBeLessThanOrEqual(2 + UNIT_D1);
        expect(yield* h.asks()).toEqual(["1/0"]);
        const drained = yield* h.drain({}, {}, T0 + 1);
        expect(drained.forgotten).toBe(1);
        expect(yield* h.live()).toEqual([]);
        expect(yield* h.asks()).toEqual([]);
      }).pipe(Effect.provide(Db)),
    );

    // The repository went between its read and its config file's: the installation decides.
    it.effect("aRepositoryGitHubCannotShowByItsNodeAsksForTheInstallation", () =>
      Effect.gen(function* () {
        const h = harness();
        const o = h.account("o");
        h.install(o.id, 1);
        const r = h.repo(o.id, "a");
        yield* h.ask(1, r.id);
        const drained = yield* h.drain({
          onCall: (at) =>
            Effect.sync(() => {
              if (at === 1) r.deleted = true;
            }),
        });
        expect([drained.escalated, drained.written]).toEqual([1, 1]);
        expect(h.lines()).toEqual(["owner", "repository", "configured", "installation", "listing"]);
        expect(yield* h.live()).toEqual([]);
      }).pipe(Effect.provide(Db)),
    );

    it.effect("aRunCallsDueOnlyWithRoomForAUnitAfterIt", () =>
      Effect.gen(function* () {
        const h = harness();
        for (let n = 1; n <= UNITS_PER_CALL + 1; n++) {
          h.install(h.account(`o${n}`).id, n);
          yield* h.ask(n, 0, T0 - 100 + n);
        }
        // Its hold, a `due`, a unit each, and room for neither another `due` and a unit.
        const budget = 2 + UNITS_PER_CALL + UNIT_D1;
        const drained = yield* h.drain({}, { d1Budget: budget });
        expect(drained.written).toBe(UNITS_PER_CALL);
        expect(drained.d1Calls).toBe(2 + UNITS_PER_CALL + 1);
      }).pipe(Effect.provide(Db)),
    );

    // Each ask is served at most once a run: one asked again while its installation's read was in
    // flight waits for the next run.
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
          onCall: (at) =>
            at === 0 ? Effect.orDie(d.ask([{ installationId: 1, repoId: 1 }], T0)) : Effect.void,
        });
        expect(h.lines()).toEqual(["installation", "listing", "configured"]);
        expect(yield* h.asks()).toEqual(["1/1"]);
        yield* h.drain({}, {}, T0 + 1);
        expect(yield* h.asks()).toEqual([]);
      }).pipe(Effect.provide(Db)),
    );

    it.effect("aSecondRunAtTheSameMomentFindsTheFirstHolding", () =>
      Effect.gen(function* () {
        const h = harness();
        h.install(h.account("o").id, 1);
        yield* h.ask(1);
        const inner: Array<boolean> = [];
        const context = yield* Effect.context<Discovered | Retention>();
        yield* h.drain({
          onCall: (at) =>
            at === 0
              ? Effect.orDie(
                  Effect.map(
                    Effect.provide(
                      drainWith(T0, {
                        budget: 10,
                        d1Budget: 10,
                        holdMs: 20 * 60_000,
                        holder: "second",
                      }),
                      Layer.merge(h.gh, Layer.succeedContext(context)),
                    ),
                    (d) => {
                      inner.push(d.held);
                    },
                  ),
                )
              : Effect.void,
        });
        expect(inner).toEqual([true]);
      }).pipe(Effect.provide(Db)),
    );

    it.effect("aRateLimitOnARepositorysReadEndsTheRunAndKeepsTheAsk", () =>
      Effect.gen(function* () {
        const h = harness();
        const o = h.account("o");
        h.install(o.id, 1);
        h.repo(o.id, "a");
        yield* h.ask(1, 1);
        const drained = yield* h.drain({ rateLimitAt: 0 });
        expect(Option.isSome(drained.rateLimitedUntil)).toBe(true);
        expect(h.lines()).toEqual(["owner"]);
        expect(yield* h.asks()).toEqual(["1/1"]);
      }).pipe(Effect.provide(Db)),
    );
  });
});
