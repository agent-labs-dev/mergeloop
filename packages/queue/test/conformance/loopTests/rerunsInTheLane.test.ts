// The Rust's reruns in the lane (`crates/mergepatrol/src/queue/loop_tests.rs`, the tests after
// `failing_job`): a failed required check whose GitHub Actions jobs may run again runs them again
// once, before any fix; a flaky one merges with no fix, and its merge comment says so. Then what
// this port adds: the run and head the rule judged are the ones the call names, and a rerun asks
// nothing of the runner.
import { describe, expect } from "@effect/vitest";
import { Loop } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { test } from "../../support/conformance.ts";
import { FAILED, Fake, type State, TRIGGER } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

/** Rust's `failing_job`: `ci` fails on every commit, as a GitHub Actions job that may run again. */
const failingJob = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.checks.set("ci", "Failed");
  s.actions = true;
};

const flaky = (s: State) => {
  failingJob(s);
  s.flaky = true;
};

const JOB =
  "`ci`, a test failure, in its step `test` ([failed attempt](https://github.com/o/r/actions/runs/1/job/ci))";

describe("loop_tests: a failed job run again in the lane", () => {
  test(
    "aFailedJobRunsAgainOnceAndAFlakyOneMergesWithNoFix",
    () => Run.onTheLane(new Fake(flaky)),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.fixes).toEqual([]);
        expect(run.gh.state.reran).toEqual(["pr-1-r1"]);
        expect(yield* run.kinds(1)).toEqual([
          "enqueued",
          "rebasing",
          "published",
          "rerunning",
          "rerun-passed",
          "merged",
        ]);
        const comments = run.commentsOn(1);
        expect(comments.some((c) => c.includes("Running the failed jobs again once"))).toBe(true);
        expect(yield* run.messages(1, "rerun-passed")).toEqual([JOB]);
        expect(comments.at(-1)).toBe(
          `Merged as ${run.gh.state.mergeCommits.get(1)}.\n\nIts failed jobs passed when they ran again, so their failure was likely flaky: ${JOB}.`,
        );
        // Merged, the PR's flaky jobs are forgotten.
        expect(Option.isNone(run.flakes.notes("main", 1 as never))).toBe(true);
        expect(run.flakes.reran.size).toBe(0);
      }),
  );

  test(
    "aMergeRetriedAfterALabelErrorKeepsTheFlakyJobsInItsComment",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          flaky(s);
          s.failingLabelRemovals = 1;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        expect(Result.isFailure(yield* run.tryTick())).toBe(true);
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        expect(run.commentsOn(1).at(-1)).toContain(`likely flaky: ${JOB}`);
      }),
  );

  // The Rust's lane save fails after the merge; here the step's commit is cut, and the step replays.
  test(
    "aMergeRetriedAfterALaneSaveErrorKeepsTheFlakyJobsInItsComment",
    () => Run.onTheLane(new Fake(flaky)),
    (run) =>
      Effect.gen(function* () {
        let cut = false;
        run.onCall = (_, name) =>
          Effect.sync(() => {
            if (!cut && name === "merge") {
              cut = true;
              run.commitFault = run.commits + 1;
            }
          });
        yield* run.tick();
        expect(run.evictions).toBeGreaterThan(0);
        expect(run.merged()).toEqual([1]);
        expect(run.commentsOn(1).at(-1)).toContain(`likely flaky: ${JOB}`);
      }),
  );

  test(
    "aJobThatPassesAfterALostRunnerReportsAnInfrastructureFailure",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          flaky(s);
          s.lostRunner = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        const passed = yield* run.messages(1, "rerun-passed");
        expect(passed).toHaveLength(1);
        expect(passed[0]).toContain(
          "an infrastructure failure: no step failed, and the job ended `failure`",
        );
      }),
  );

  test(
    "aJobThatFailsAgainReportsNoFlake",
    () => Run.onTheLane(new Fake(failingJob)),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.messages(1, "rerun-passed")).toEqual([]);
        expect(run.commentsOn(1).at(-1)?.split("\n")).toHaveLength(1);
      }),
  );

  test(
    "aJobThatFailsAgainIsFixedAndTheFixRunsAgainOnItsOwnHead",
    () => Run.onTheLane(new Fake(failingJob)),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.fixes).toEqual([["ci"]]);
        // The fix's head passes: only the rebased head ran again, once.
        expect(run.gh.state.reran).toEqual(["pr-1-r1"]);
        expect((yield* run.kinds(1)).slice(3)).toEqual([
          "rerunning",
          "fixing",
          "published",
          "merged",
        ]);
      }),
  );

  test(
    "withNoFixesAFailedJobRunsAgainBeforeThePrIsEjected",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          failingJob(s);
          s.fixesUsed.set(1, 3);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.fixes).toEqual([]);
        expect(run.gh.state.reran).toHaveLength(1);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
  );

  test(
    "aRerunGithubRefusesGoesOnToTheFix",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          failingJob(s);
          s.rerunRefused = Option.some("the App needs `actions: write`");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.fixes).toEqual([["ci"]]);
        expect(yield* run.kinds(1)).toContain("rerun-failed");
        expect(run.merged()).toEqual([1]);
      }),
  );
});

describe("a failed job run again in the lane, beyond the Rust's tests", () => {
  // Fair use counts the runs asked of the runner: a rerun asks GitHub, and none of the runner.
  test(
    "aRerunCountsNothingTowardFairUse",
    () => Run.onTheLane(new Fake(flaky)),
    (run) =>
      Effect.gen(function* () {
        const started: Array<string> = [];
        run.billing = {
          gate: () => Effect.succeedNone,
          queued: () => Effect.void,
          jobStarted: (_, id) => Effect.sync(() => void started.push(id)),
          jobEnded: () => Effect.void,
          jobRefused: () => Effect.void,
        };
        yield* run.tick();
        expect(run.gh.state.reran).toEqual(["pr-1-r1"]);
        const asked = run.gh.log.filter(([name]) => name === "sandbox.start");
        // The rebase alone: the job the lane started before its checks.
        expect(asked).toHaveLength(1);
        expect(started).toHaveLength(1);
        expect(run.merged()).toEqual([1]);
      }),
  );

  // The run the rule judged, on the head it judged, is what the call names: a push since leaves
  // the new head's checks as they were, and the lane judges the new head afresh.
  test(
    "aRerunAsksForTheRunJudgedOnTheHeadJudgedAndLeavesAPushedHeadAlone",
    () => Run.onTheLane(new Fake(flaky)),
    (run) =>
      Effect.gen(function* () {
        let pushed = false;
        run.onCall = (_, name) =>
          Effect.sync(() => {
            // Pushed as the run's failed jobs are read, before the rerun is asked.
            if (!pushed && name === "failedJobs") {
              pushed = true;
              run.gh.state.push(1, "pushed");
              run.gh.state.checksOn.set("pushed", new Map([["ci", "Failed"]]));
            }
          });
        yield* run.tick();
        const asked = run.gh.log.filter(([name]) => name === "rerunFailedJobs");
        expect(asked[0]?.slice(1)).toEqual(["pr-1-r1", 1]);
        // The new head's checks were not run again by it: its own run was, later, on its own.
        expect(run.gh.state.reran[0]).toBe("pr-1-r1");
        expect(yield* run.kinds(1)).toContain("head-moved");
        // The old head's flaky jobs are not the new head's: no note of them on the merge.
        expect(run.commentsOn(1).at(-1)).not.toContain("pr-1-r1");
      }),
  );

  // GitHub that never shows the jobs running again: the job waits `RERUN_STARTS_WITHIN`, no more,
  // and goes on to the fix, not asking again on that head.
  test(
    "aRerunGithubNeverStartsGoesOnToTheFixAfterTwoMinutes",
    () => Run.onTheLane(new Fake(failingJob)),
    (run) =>
      Effect.gen(function* () {
        // GitHub takes the ask, and the run keeps reading as one to run again.
        run.gh.state.rerunNeverStarts = true;
        yield* run.tick();
        yield* TestClock.adjust(Duration.toMillis(Loop.RERUN_STARTS_WITHIN));
        yield* run.tick();
        expect(yield* run.messages(1, "rerun-failed")).toEqual([
          "GitHub did not start the failed jobs again within 2 minutes",
        ]);
        const events = yield* (yield* RepoStore).events(Option.none(), 1_000);
        const at = (kind: string) =>
          Date.parse(events.find((e) => e.pr === 1 && e.kind === kind)?.at ?? "");
        expect(at("rerun-failed") - at("rerunning")).toBe(
          Duration.toMillis(Loop.RERUN_STARTS_WITHIN),
        );
        expect(run.rebase.fixes).toEqual([["ci"]]);
      }),
  );

  // A step cut once the rerun is asked replays: the run now runs again, and is not asked twice.
  test(
    "aStepCutAfterItsRerunIsAskedDoesNotAskAgain",
    () => Run.onTheLane(new Fake(flaky)),
    (run) =>
      Effect.gen(function* () {
        let cut = false;
        run.onCall = (_, name) =>
          Effect.sync(() => {
            if (!cut && name === "rerunFailedJobs") {
              cut = true;
              run.commitFault = run.commits + 1;
            }
          });
        yield* run.tick();
        expect(run.evictions).toBeGreaterThan(0);
        expect(run.gh.log.filter(([name]) => name === "rerunFailedJobs")).toHaveLength(1);
        expect(run.merged()).toEqual([1]);
      }),
  );

  // What failed is a report only: a read of it that fails leaves it out, and the jobs run again.
  test(
    "aRerunWhoseFailedJobsCannotBeReadStillRuns",
    () => Run.onTheLane(new Fake(flaky)),
    (run) =>
      Effect.gen(function* () {
        run.gh.state.failNext.push("failedJobs");
        yield* run.tick();
        expect(run.gh.state.reran).toEqual(["pr-1-r1"]);
        expect(run.merged()).toEqual([1]);
      }),
  );

  // A refusal is of a head: the PR queued again at that head is not asked to run its jobs again.
  test(
    "aRerunGithubRefusedIsNotAskedAgainOnThatHeadWhenThePrIsQueuedAgain",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          failingJob(s);
          s.fixesUsed.set(1, 3);
          s.rerunRefused = Option.some("the App needs `actions: write`");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        // Rebased once, it sits on the trunk: queued again, its head is the one refused.
        run.rebase.rebasesOnce = true;
        yield* run.tick();
        expect(run.labels(1)).toEqual([FAILED]);
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, run.gh.state.head(1));
        yield* run.tick();
        expect(run.gh.log.filter(([name]) => name === "rerunFailedJobs")).toHaveLength(1);
      }),
  );

  // The step that reports the flaky jobs is cut at its commit: its replay reports them again, and
  // the PR merges with them in its comment.
  test(
    "aReportOfFlakyJobsCutAtItsCommitIsMadeAgain",
    () => Run.onTheLane(new Fake(flaky)),
    (run) =>
      Effect.gen(function* () {
        let cut = false;
        run.onCall = (_, name) =>
          Effect.sync(() => {
            // Only the checks' judgment reads whether workflows run: the poll after the rerun does not.
            if (!cut && name === "workflowsRunning" && run.gh.state.reran.length === 1) {
              cut = true;
              run.commitFault = run.commits + 1;
            }
          });
        yield* run.tick();
        expect(cut).toBe(true);
        expect(run.evictions).toBeGreaterThan(0);
        expect(yield* run.messages(1, "rerun-passed")).toEqual([JOB]);
        expect(run.commentsOn(1).at(-1)).toContain(`likely flaky: ${JOB}`);
      }),
  );
});
