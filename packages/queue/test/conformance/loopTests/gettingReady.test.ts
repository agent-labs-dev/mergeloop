// `loop_tests/getting_ready.rs`: getting a PR ready off the lane, its jobs run beside the lane.
// The Rust's run them end to end, with real git and an agent that needs no model; here the queue's
// script plays both, and in the requester's `loop` project each job runs through the adapter. What
// of a Rust test is git's (the files a rebase leaves, the commits a fix makes, a branch already on
// its trunk rebased with no job) is the script's to say, and is not asserted here: the script runs
// each rebase the lane asks for. What is asserted instead is whose agent ran.
import { describe, expect } from "@effect/vitest";
import { QueueStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { test, todo } from "../../support/conformance.ts";
import { Fake, type State } from "../../support/FakeGitHub.ts";
import { Run, seed } from "../../support/Run.ts";

const FAILED = "mergeloop:failed";

/** One PR behind the trunk, as the Rust's `World::one_pr` makes it. */
const onePr = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.strict = true;
  s.checks.set("ci", "Passed");
  s.behind.push("pr-1-v0");
};

/** The Rust's `checks_fail`: `ci` fails on the PR's head. */
const checksFail = (s: State) => s.checksOn.set(s.head(1 as never), new Map([["ci", "Failed"]]));

/** A run with the jobs beside the lane run. */
const ready = (setup: (s: State) => void) => Run.new(new Fake(setup)).jobsBesideTheLane(true);

/** Ticks until `done`, as the Rust's `tick_until`. */
const tickUntil = (run: Run, done: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 20 && !done(); i++) yield* run.tick();
    expect(done(), "it settled").toBe(true);
  });

/** Whether any rebase the lane asked for had its agent resolve a conflict. */
const laneAgent = Effect.map(
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ spec: string }>`SELECT spec FROM jobs WHERE trunk = 'main'`,
  ),
  (rows) =>
    rows.some((r) => (JSON.parse(r.spec) as { conflicts?: string }).conflicts === "resolve"),
);

const did = (run: Run, n: number, kind: string) =>
  Effect.map(run.kinds(n as never), (ks) => ks.includes(kind));

/** What billing was told of the jobs: counted, and taken back. */
const started = new Set<string>();
const ended = new Set<string>();

// Through the requester's adapter and a stack's run, in `packages/requester/test/loop/
// gettingReadyThroughTheRun.test.ts`: `aStackSLowerLayerIsFixedOffTheLaneAndTheLayerAboveGoesOntoIt`,
// `aRestackThatFailsAfterTheFixLeavesTheStackToTheLane` (differing from the Rust on purpose),
// `aPushToTheLayerAboveWhileAFixRunsStopsItsPush` and `aRebaseThatRunsOutOfTimeMergesTheTrunkInInstead`.
describe("getting_ready", () => {
  test(
    "aConflictTheLaneFindsIsRebasedOffItThenMerges",
    () =>
      ready((s) => {
        onePr(s);
      }),
    (run) =>
      Effect.gen(function* () {
        run.rebase.conflictsOn = [1];
        run.rebase.resolvable = true;
        // The lane finds the conflict, and leaves the PR as it is.
        run.jobsBesideTheLane(false);
        const before = run.gh.state.head(1 as never);
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(PrepRebasing)"]]);
        expect(run.gh.state.head(1 as never), "the lane leaves it as it is").toBe(before);
        run.jobsBesideTheLane(true);
        yield* tickUntil(run, () => run.merged().length > 0);
        expect(yield* laneAgent, "getting ready's agent resolved it, not the lane's").toBe(false);
        expect(yield* did(run, 1, "published")).toBe(true);
        expect(yield* did(run, 1, "ejected")).toBe(false);
      }),
  );

  test(
    "aConflictGithubShowsIsRebasedBeforeTheLaneSeesIt",
    () =>
      ready((s) => {
        onePr(s);
        s.pr(1).conflicting = true;
      }),
    (run) =>
      Effect.gen(function* () {
        run.rebase.resolvable = true;
        yield* tickUntil(run, () => run.merged().length > 0);
        expect(yield* laneAgent, "the lane needs no agent").toBe(false);
        expect(yield* did(run, 1, "published")).toBe(true);
      }),
  );

  test(
    "aRebaseTheProviderWillNotRunHoldsThePrAndRunsAgainUncounted",
    () => {
      const run = ready((s) => {
        onePr(s);
        s.pr(1).conflicting = true;
      });
      started.clear();
      ended.clear();
      run.billing = {
        gate: () => Effect.succeedNone,
        queued: () => Effect.void,
        jobStarted: (_, id) => Effect.sync(() => void started.add(id)),
        jobEnded: (_, id) => Effect.sync(() => void ended.add(id)),
        jobRefused: () => Effect.void,
      };
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        run.rebase.resolvable = true;
        let unavailable = 2;
        run.rebase.unavailable = "Credit balance is too low";
        let held = 0;
        for (let i = 0; i < 20 && run.merged().length === 0; i++) {
          yield* run.tick();
          const [entry] = yield* run.lane();
          // Off the lane, the PR waits on a person to restore the agent, and says why.
          if (entry?.[1].includes("AgentUnavailable")) {
            expect(entry[1]).toContain("Credit balance is too low");
            held += 1;
            unavailable -= 1;
            if (unavailable === 0) run.rebase.unavailable = undefined;
            // The agent tries again at once, not once its wait is up.
            yield* seed(Effect.flatMap(QueueStore, (q) => q.deletePrepMark(1, "unavailable")));
          }
        }
        expect(run.merged()).toEqual([1]);
        expect(held, "each refused job held the PR until the agent tried again").toBe(2);
        expect(yield* did(run, 1, "agent-unavailable")).toBe(true);
        expect(yield* did(run, 1, "prep-left"), "the lane's agent cannot run either").toBe(false);
        // Each refused job counted as it was asked, and was taken back; the one that ran stands.
        expect(ended.size, "each refused job is taken back").toBe(2);
        expect([...ended].every((id) => started.has(id))).toBe(true);
        expect(started.size).toBeGreaterThan(ended.size);
      }),
  );

  test(
    "aFailedCheckIsFixedOffTheLaneThenMerges",
    () =>
      ready((s) => {
        s.addPr(1);
        s.required = ["ci"];
        checksFail(s);
      }),
    (run) =>
      Effect.gen(function* () {
        run.jobsBesideTheLane(false);
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(PrepFixing)"]]);
        run.jobsBesideTheLane(true);
        yield* tickUntil(run, () => run.merged().length > 0);
        expect(run.rebase.fixes).toEqual([["ci"]]);
        expect(yield* did(run, 1, "fixing")).toBe(true);
      }),
  );

  test(
    "aFailedCheckOnAPrBehindTheTrunkRebasesItFirstWithNoFix",
    () =>
      ready((s) => {
        onePr(s);
        checksFail(s);
      }),
    (run) =>
      Effect.gen(function* () {
        yield* tickUntil(run, () => run.rebase.rebases > 0);
        expect(run.rebase.fixes).toEqual([]);
        expect(run.rebase.rebases).toBe(1);
      }),
  );

  test(
    "aFailureTheLaneFindsIsFixedOffItThenMerges",
    () =>
      ready((s) => {
        onePr(s);
        s.checks.set("ci", "Passed");
        // Only the head the lane rebased fails: the fix's passes.
        s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
      }),
    (run) =>
      Effect.gen(function* () {
        run.jobsBesideTheLane(false);
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, "Held(PrepFixing)"]]);
        expect(yield* did(run, 1, "fixing"), "the lane leaves it as it is").toBe(false);
        run.jobsBesideTheLane(true);
        yield* tickUntil(run, () => run.merged().length > 0);
        expect(run.rebase.fixes).toHaveLength(1);
        expect(yield* did(run, 1, "fixing")).toBe(true);
        expect(yield* did(run, 1, "ejected")).toBe(false);
      }),
  );

  test(
    "aJobThatFailsLeavesThePrToTheLane",
    () =>
      ready((s) => {
        s.addPr(1);
        s.required = ["ci"];
        checksFail(s);
        s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
      }),
    (run) =>
      Effect.gen(function* () {
        // A check it cannot fix.
        run.rebase.fixFails = "the agent broke";
        yield* tickUntil(run, () => run.labels(1 as never).includes(FAILED));
        expect(yield* did(run, 1, "prep-left")).toBe(true);
        expect(run.labels(1 as never)).toEqual([FAILED]);
        expect(run.rebase.fixes, "off the lane, then on it").toHaveLength(2);
      }),
  );

  test(
    "aJobThatFailsLeavesThePrToTheLane:aConflictItCannotResolve",
    () =>
      ready((s) => {
        onePr(s);
        s.pr(1).conflicting = true;
      }),
    (run) =>
      Effect.gen(function* () {
        run.rebase.conflictsOn = [1];
        yield* tickUntil(run, () => run.labels(1 as never).includes(FAILED));
        expect(yield* did(run, 1, "prep-left")).toBe(true);
        expect(run.rebase.rebases, "off the lane, then on it").toBe(2);
      }),
  );

  test(
    "aPrThatLeftBeforeItsJobStartsGetsNoAgent",
    () =>
      ready((s) => {
        onePr(s);
        checksFail(s);
      }),
    (run) =>
      Effect.gen(function* () {
        run.jobsBesideTheLane(false);
        yield* run.tick();
        expect(yield* run.prepAsked()).toHaveLength(1);
        run.gh.state.pr(1).labels = [];
        run.jobsBesideTheLane(true);
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([]);
        expect([run.rebase.rebases, run.rebase.fixes]).toEqual([0, []]);
      }),
  );

  todo("aBranchThatMergedTheTrunkInIsMergedAgainWithNoAgentAndNoForce", "prep");
  todo("aRepoThatMergesByRebasingGetsARebase", "prep");
  todo("aRebaseThatRunsOutOfTimeWhereItCannotMergeRunsAgainNotEjected", "prep");
  todo("aRebaseWhoseAgentRunsOutOfTimeRunsAgainNotEjected", "prep");
  todo("aLayerOverARebasedOneIsRebasedToo", "prep");
  todo("aLayerOverAMergedOneMayMergeToo", "prep");
  todo("aFlakyJobRunsAgainOffTheLaneAndMergesWithNoFix", "reruns");
  todo("aJobThatFailsAgainWithoutAModelKeyEjectsWithNoAgent", "reruns");
  todo("aFixWhoseAgentRunsOutOfTimeRunsAgainNotEjected", "prep");
  todo("aReviewSFindingsGoBackToTheAuthorAndAreNeverFixed", "reviews");
  // Not declared: the Rust's tests of its local git cache, which has no counterpart here, and of
  // its job slots: a job reads its PR's head as the runner accepts it (`packages/sandbox`), and a
  // job beside the lane whose PR leaves is stopped (`jobsBesideTheLaneStops.test.ts`). A timed-out
  // rebase's fallback is a run of its own, which mints its own tokens. One PR's branch is moved by
  // the job runner, which cannot see the queue: the stack's single update and a retitle, which the
  // requester makes, are held by its own tests (`stackRunFix`, `adapter`).
  todo("aPrThatLeavesWhileItsCheckFixRunsGetsNoPush", "a runner's publish that asks the queue");
  todo("aPrThatLeavesWhileItsRebaseRunsGetsNoPush", "a runner's publish that asks the queue");
  todo("onlyTheLayerWhoseConflictTheAgentResolvedLosesItsApproval", "reviews");
  todo("aCleanRebaseKeepsEveryLayersApproval", "reviews");
  todo("aPrPushedToDuringTheReviewGetsNoOutOfDateReview", "reviews");
  todo("aPushWhileAReviewWaitsOrRunsDropsItForTheNewHead", "reviews");
  todo("aReviewThatReachesALimitFailsOnceAndItsNextHeadDoesNotRunAgain", "reviews");
  todo("theNextReviewSaysWhatBecameOfWhatTheLastSentBack", "reviews");
  todo("aReviewThatClearsEverythingResolvesAndDismissesWhatItFoundFixed", "reviews");
  todo("aReviewThatAsksAHumanCommentsAndDismissesWhatItSentBack", "reviews");
});
