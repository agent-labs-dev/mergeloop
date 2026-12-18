// The Rust's reruns in the lane (`crates/mergepatrol/src/queue/loop_tests.rs`, the tests after
// `failing_job`): a failed required check whose GitHub Actions jobs may run again runs them again
// once, before any fix; a flaky one merges with no fix, and its merge comment says so. Then what
// this port adds: the run and head the rule judged are the ones the call names, and a rerun asks
// nothing of the runner.
import { describe, expect } from "@effect/vitest";
import { Job } from "@mergeloop/core";
import { Loop } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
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

/** When PR 1's first event of `kind` was recorded. */
const eventAt = (kind: string) =>
  Effect.map(
    Effect.flatMap(RepoStore, (store) => store.events(Option.none(), 1_000)),
    (events) => Date.parse(events.find((e) => e.pr === 1 && e.kind === kind)?.at ?? ""),
  );

const sandboxRuns = (run: Run) => run.gh.log.filter(([name]) => name === "sandbox.start").length;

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
        expect(yield* run.flakes()).toEqual([]);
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
        // GitHub's own refusal, at once: no wait for a rerun it said it will not run.
        expect(yield* run.messages(1, "rerun-failed")).toEqual(["the App needs `actions: write`"]);
        expect((yield* eventAt("rerun-failed")) - (yield* eventAt("rerunning"))).toBe(0);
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
        // The new head, rebased, had its own failed run run again, once; no fix.
        expect(run.gh.state.reran).toEqual(["pr-1-r1", "pr-1-r2"]);
        expect(run.rebase.fixes).toEqual([]);
        expect(run.merged()).toEqual([1]);
        // The old head's flaky jobs are not the new head's: no note of them on the merge.
        expect(run.commentsOn(1).at(-1)).not.toContain("runs/1/");
      }),
  );

  // GitHub that never shows the jobs running again: the job waits `RERUN_STARTS_WITHIN`, no more,
  // and goes on to the fix, not asking again on that head. The Rust slept inside one pass; here
  // the wait is the job's, polled.
  test(
    "aRerunGithubNeverStartsGoesOnToTheFixAfterTwoMinutesItsWaitPolledDifferingFromTheRustOnPurpose",
    () => Run.onTheLane(new Fake(failingJob)),
    (run) =>
      Effect.gen(function* () {
        // GitHub takes the ask, and the run keeps reading as one to run again.
        run.gh.state.rerunNeverStarts = true;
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
        expect(yield* run.messages(1, "rerun-failed")).toEqual(["the App needs `actions: write`"]);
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

  // GitHub's API shows a rerun it took only some reads later. A step cut after the ask replays,
  // finds the run still listed, and asks again: GitHub's answer, that it runs already, is no
  // refusal, and the wait from the recorded ask decides. The Rust never asked twice.
  test(
    "aRerunAskedAgainAfterACutStepIsNoRefusalWhileGithubLagsDifferingFromTheRustOnPurpose",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          flaky(s);
          s.rerunLag = 3;
        }),
      ),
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
        expect(run.gh.log.filter(([name]) => name === "rerunFailedJobs")).toHaveLength(2);
        expect(run.gh.state.rerunsAlreadyRunning).toBe(1);
        expect(yield* run.kinds(1)).not.toContain("rerun-failed");
        expect(yield* run.messages(1, "rerunning")).toHaveLength(1);
        expect(run.rebase.fixes).toEqual([]);
        expect(yield* run.messages(1, "rerun-passed")).toEqual([JOB]);
        expect(run.merged()).toEqual([1]);
      }),
  );

  // The checks are read every `RERUN_POLL` until GitHub shows the runs running again.
  test(
    "aRerunIsReadEveryPollUntilGithubShowsItRunning",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          flaky(s);
          s.rerunLag = 3;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        // Three reads still list it; the fourth, a poll later, does not: the Rust's 5 seconds each.
        expect((yield* eventAt("rerun-passed")) - (yield* eventAt("rerunning"))).toBe(4 * 5_000);
        expect(run.merged()).toEqual([1]);
      }),
  );

  // A GitHub failure in the ask is tried again in place: the run stays, nothing is asked of the
  // runner, and no rebase starts over. The Rust took it as a failed rerun, and fixed.
  test(
    "aGithubFailureAskingTheRerunIsTriedAgainInPlaceDifferingFromTheRustOnPurpose",
    () => Run.onTheLane(new Fake(flaky)),
    (run) =>
      Effect.gen(function* () {
        run.gh.state.failNext.push("rerunFailedJobs");
        yield* run.tick();
        expect(run.gh.log.filter(([name]) => name === "rerunFailedJobs")).toHaveLength(2);
        expect(run.gh.state.reran).toEqual(["pr-1-r1"]);
        // The rebase before the checks, and no runner run after: a 5xx asks none.
        expect(sandboxRuns(run)).toBe(1);
        expect(run.rebase.fixes).toEqual([]);
        expect(yield* run.kinds(1)).not.toContain("rerun-failed");
        expect(run.merged()).toEqual([1]);
      }),
  );

  // So is a failed read of the checks while the job waits for the rerun to show.
  test(
    "aGithubFailureReadingTheChecksInTheWaitIsTriedAgainInPlace",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          flaky(s);
          s.rerunLag = 2;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        let failed = false;
        run.onCall = (_, name) =>
          Effect.sync(() => {
            if (!failed && name === "checks" && run.gh.state.reran.length === 1) {
              failed = true;
              run.gh.state.failNext.push("checks");
            }
          });
        yield* run.tick();
        expect(failed).toBe(true);
        expect(sandboxRuns(run)).toBe(1);
        expect(run.rebase.fixes).toEqual([]);
        expect(run.merged()).toEqual([1]);
      }),
  );

  // Tried again in place no longer than the wait: past it, the rerun has failed, and the fix
  // follows, with no rebase asked meanwhile.
  test(
    "aGithubFailureThatOutlastsTheWaitGoesOnToTheFix",
    () => Run.onTheLane(new Fake(failingJob)),
    (run) =>
      Effect.gen(function* () {
        run.gh.state.failingAlways.push("rerunFailedJobs");
        yield* run.tick();
        expect(yield* run.messages(1, "rerun-failed")).toEqual([
          "GitHub did not start the failed jobs again within 2 minutes",
        ]);
        expect((yield* eventAt("rerun-failed")) - (yield* eventAt("rerunning"))).toBe(
          Duration.toMillis(Loop.RERUN_STARTS_WITHIN),
        );
        expect(run.rebase.fixes).toEqual([["ci"]]);
        // The rebase, then the fix: none between.
        expect(sandboxRuns(run)).toBe(2);
      }),
  );

  // The branch is read again before the ask: a push since is judged afresh, and the old head's
  // runs are not asked. The Rust asked them, and waited on the old head.
  test(
    "aPushBeforeTheRerunIsAskedIsJudgedAfreshDifferingFromTheRustOnPurpose",
    () => Run.onTheLane(new Fake(flaky)),
    (run) =>
      Effect.gen(function* () {
        let pushed = false;
        run.onCall = (_, name) =>
          Effect.sync(() => {
            // Pushed as the checks that fail are read.
            if (!pushed && name === "checks") {
              pushed = true;
              run.gh.state.push(1, "pushed");
            }
          });
        yield* run.tick();
        expect(yield* run.kinds(1)).toContain("head-moved");
        expect(run.gh.state.reran).not.toContain("pr-1-r1");
        expect(run.merged()).toEqual([1]);
      }),
  );

  // A second workflow of the same head that fails once the first ran again runs again too: each
  // run once, as the Rust's.
  test(
    "aSecondWorkflowFailingOnTheSameHeadRunsAgainToo",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          flaky(s);
          s.required = ["ci", "e2e"];
          s.secondWorkflow = ["e2e"];
          s.checks.set("e2e", "Pending");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        let failed = false;
        run.onCall = (_, name) =>
          Effect.sync(() => {
            if (!failed && name === "rerunFailedJobs") {
              failed = true;
              const checks = run.gh.state.checksOf("pr-1-r1");
              checks.set("e2e", "Failed");
              run.gh.state.checksOn.set("pr-1-r1", checks);
            }
          });
        yield* run.tick();
        expect(run.gh.state.reran).toEqual(["pr-1-r1", "pr-1-r1#2"]);
        // One commit's jobs that ran again, reported as one once its checks pass.
        const passed = yield* run.messages(1, "rerun-passed");
        expect(passed).toHaveLength(1);
        expect(passed[0]).toContain("`e2e`");
        expect(passed[0]).toContain("`ci`");
        expect(run.rebase.fixes).toEqual([]);
        expect(run.merged()).toEqual([1]);
      }),
  );

  // A stack's lower layer failing runs its own head's jobs again, not the top's.
  test(
    "aStacksLowerLayerRunsItsOwnHeadsJobsAgain",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [1, 2] as never);
          s.required = ["ci"];
          s.actions = true;
          s.flaky = true;
          s.checks.set("ci", "Passed");
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        const asked = run.gh.log.filter(([name]) => name === "rerunFailedJobs");
        expect(asked.map((a) => a[1])).toEqual(["pr-1-r1"]);
        expect(run.gh.state.reran).toEqual(["pr-1-r1"]);
        expect(run.rebase.fixes).toEqual([]);
        expect(run.merged()).toEqual([1, 2]);
      }),
  );

  // A PR held after its flaky jobs passed keeps their note, for the comment it merges with.
  test(
    "aPrHeldAfterItsFlakyJobsPassedKeepsTheirNote",
    () => Run.onTheLane(new Fake(flaky)),
    (run) =>
      Effect.gen(function* () {
        // A review asked for as the jobs run again: the PR is held once its checks pass.
        run.onCall = (_, name) =>
          Effect.sync(() => {
            if (name === "rerunFailedJobs")
              run.gh.state.pr(1).reviewDecision = Option.some("REVIEW_REQUIRED");
          });
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("held");
        run.onCall = undefined;
        run.gh.state.pr(1).reviewDecision = Option.some("APPROVED");
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        expect(run.commentsOn(1).at(-1)).toContain(`likely flaky: ${JOB}`);
      }),
  );

  // The checks run again count their time from when GitHub showed them running, as a publish's
  // do: a rerun that runs long is not timed out by the time the first run took.
  test(
    "aRerunsChecksAreTimedFromWhenGithubShowedThemRunning",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          failingJob(s);
          s.rerunLag = 10;
          s.rerunPending = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        // GitHub showed them running at the eleventh read, a poll after the tenth.
        const shown = 11 * Duration.toMillis(Loop.RERUN_POLL);
        expect(yield* run.messages(1, "ejected")).toEqual([
          "Ejected: required checks did not finish within 3 hours: ci.",
        ]);
        expect((yield* eventAt("ejected")) - (yield* eventAt("rerunning"))).toBe(
          shown + Duration.toMillis(Job.CHECKS_TIMEOUT),
        );
      }),
  );

  // A stack's layer whose merge is not yet confirmed as its top merges keeps its note, for the
  // comment it gets once confirmed.
  test(
    "aStacksLayerStillSettlingKeepsItsNoteForItsMergeComment",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [1, 2] as never);
          s.required = ["ci"];
          s.actions = true;
          s.flaky = true;
          s.checks.set("ci", "Passed");
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        // The read of whether the lower layer merged fails once: it settles at the next tick.
        let failed = false;
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (!failed && name === "mergeState" && args[1] === 1) {
              failed = true;
              run.gh.state.failNext.push("mergeState");
            }
          });
        yield* run.tick();
        expect(failed).toBe(true);
        yield* run.tick();
        expect(run.merged()).toEqual([1, 2]);
        expect(run.commentsOn(1).at(-1)).toContain("likely flaky");
        expect(run.commentsOn(2).at(-1)).toContain("likely flaky");
      }),
  );

  // A PR that leaves the queue, here while held, takes its note with it: queued again, it merges
  // with none of it.
  test(
    "aPrThatLeavesForgetsItsNote",
    () => Run.onTheLane(new Fake(flaky)),
    (run) =>
      Effect.gen(function* () {
        run.onCall = (_, name) =>
          Effect.sync(() => {
            if (name === "rerunFailedJobs")
              run.gh.state.pr(1).reviewDecision = Option.some("REVIEW_REQUIRED");
          });
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("held");
        run.onCall = undefined;
        run.gh.state.pr(1).labels = [];
        yield* run.unlabeled(1);
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("dequeued");
        expect(yield* run.flakes()).toEqual([]);
        run.gh.state.pr(1).reviewDecision = Option.some("APPROVED");
        run.gh.state.pr(1).labels = [TRIGGER];
        yield* run.labeled(1, run.gh.state.head(1));
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        // Rebased again, its new head's jobs ran again on their own: the note is theirs alone.
        expect(run.gh.state.reran).toEqual(["pr-1-r1", "pr-1-r2"]);
        expect(run.commentsOn(1).at(-1)).toContain("actions/runs/2/");
        expect(run.commentsOn(1).at(-1)).not.toContain("actions/runs/1/");
      }),
  );

  // A stack's layer that settles as not merged is let go, and its note with it.
  test(
    "aStacksLayerLetGoAsNotMergedForgetsItsNote",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [1, 2] as never);
          s.required = ["ci"];
          s.actions = true;
          s.flaky = true;
          s.checks.set("ci", "Passed");
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        // The read of whether the lower layer merged fails once: it settles at the next tick.
        let failed = false;
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (!failed && name === "mergeState" && args[1] === 1) {
              failed = true;
              run.gh.state.failNext.push("mergeState");
            }
          });
        yield* run.tick();
        expect(failed).toBe(true);
        expect((yield* run.flakes()).map((f) => f.pr)).toEqual([1]);
        // GitHub says, at last, that the lower layer did not merge.
        run.gh.state.merged = run.gh.state.merged.filter((n) => n !== 1);
        run.gh.state.mergeCommits.delete(1 as never);
        run.gh.state.pr(1).state = "OPEN";
        yield* run.tick();
        expect(yield* run.kinds(1)).not.toContain("merged");
        expect(yield* run.flakes()).toEqual([]);
      }),
  );

  // A refusal is of the failing layer's PR and head, not of the unit: PR 1 refused as a stack's
  // lower layer is not asked again alone at that head.
  test(
    "aRefusalOfAStacksLayerHoldsForThatPrAlone",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [1, 2] as never);
          s.required = ["ci"];
          s.actions = true;
          s.checks.set("ci", "Passed");
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
          s.fixesUsed.set(1, 3);
          s.fixesUsed.set(2, 3);
          s.rerunRefused = Option.some("the App needs `actions: write`");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        run.rebase.rebasesOnce = true;
        yield* run.tick();
        expect(run.labels(1)).toContain(FAILED);
        expect(yield* run.kinds(1)).toContain("rerun-failed");
        // Out of the stack, queued again alone at the head refused.
        const one = run.gh.state.pr(1);
        one.stack = Option.none();
        one.labels = [TRIGGER];
        run.gh.state.pr(2).labels = [];
        yield* run.labeled(1, run.gh.state.head(1));
        yield* run.tick();
        // Judged failing at that head again, and ejected with no rerun asked.
        expect((yield* run.kinds(1)).filter((k) => k === "enqueued")).toHaveLength(2);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.gh.log.filter(([name]) => name === "rerunFailedJobs")).toHaveLength(1);
      }),
  );

  // And the other way: PR 1 refused alone is not asked again as a stack's lower layer at that head.
  test(
    "aRefusalOfAPrAloneHoldsForItAsAStacksLayer",
    () =>
      Run.onTheLane(
        new Fake((s) => {
          s.addStack(10 as never, [1, 2] as never, [1] as never);
          s.pr(1).stack = Option.none();
          s.required = ["ci"];
          s.actions = true;
          s.checks.set("ci", "Passed");
          s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
          s.fixesUsed.set(1, 3);
          s.fixesUsed.set(2, 3);
          s.rerunRefused = Option.some("the App needs `actions: write`");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        run.rebase.rebasesOnce = true;
        yield* run.tick();
        expect(run.labels(1)).toEqual([FAILED]);
        expect(yield* run.kinds(1)).toContain("rerun-failed");
        // Stacked under PR 2, queued again at the head refused.
        const one = run.gh.state.pr(1);
        one.stack = Option.some({ number: 10 as never, baseRefName: "main" });
        one.labels = [TRIGGER];
        run.gh.state.pr(2).labels = [TRIGGER];
        yield* run.labeled(1, run.gh.state.head(1));
        yield* run.labeled(2, run.gh.state.head(2));
        yield* run.tick();
        expect((yield* run.kinds(1)).filter((k) => k === "enqueued")).toHaveLength(2);
        expect(run.labels(1)).toContain(FAILED);
        expect(run.gh.log.filter(([name]) => name === "rerunFailedJobs")).toHaveLength(1);
      }),
  );
});
