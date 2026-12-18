// The Rust's reruns off the lane (`crates/mergepatrol/src/queue/prep.rs`, `Work::Rerun`; the tests
// in `loop_tests.rs` and `loop_tests/getting_ready.rs`): a failed required check whose GitHub
// Actions jobs may run again is run again by getting ready before any fix, once, holding the PR
// as waiting for its checks; a refusal on a head is not asked again there.
import { describe, expect } from "@effect/vitest";
import { Loop } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { test } from "../../support/conformance.ts";
import { Fake, type State, TRIGGER } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

/** Rust's `failing_job`: `ci` fails on every commit, as a GitHub Actions job that may run again. */
const failingJob = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.checks.set("ci", "Failed");
  s.actions = true;
};

const RERUN = { kind: "rerun", layer: 0, failed: ["ci"], runs: [1] } as const;
const FIX = { kind: "fix", layer: 0, failed: ["ci"] } as const;

describe("loop_tests: a failed job run again off the lane", () => {
  test(
    "aFailedJobRunsAgainOffTheLaneBeforeAFix",
    () => Run.new(new Fake(failingJob)),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, 'Held(PrepChecks { waiting: ["ci"] })']]);
        expect(yield* run.prepAsked()).toEqual([[1, RERUN]]);
        yield* run.prepTake();
        yield* run.prepEnd(1);
        // Once it ran again, its failure is the fix's.
        run.gh.state.reran.push(run.gh.state.head(1 as never));
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([[1, FIX]]);
      }),
  );

  test(
    "withNoFixesLeftAFailedJobStillRunsAgainOffTheLane",
    () =>
      Run.new(
        new Fake((s) => {
          failingJob(s);
          s.fixesUsed.set(1 as never, 3);
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([[1, RERUN]]);
        expect(run.labels(1), "it stays queued").toEqual([TRIGGER]);
      }),
  );

  test(
    "aRerunGithubRefusedOffTheLaneIsNotAskedAgainOnThatHead",
    () => Run.new(new Fake(failingJob)),
    (run) =>
      Effect.gen(function* () {
        const head = run.gh.state.head(1 as never);
        yield* Effect.flatMap(QueueStore, (q) =>
          q.setFlake({ pr: 1, head, kind: "refused", at: 0, body: "" }),
        );
        yield* run.tick();
        expect(yield* run.prepAsked()).toEqual([[1, FIX]]);
      }),
  );
});

describe("loop_tests::getting_ready: a failed job run again off the lane", () => {
  test(
    "aFlakyJobRunsAgainOffTheLaneAndMergesWithNoFix",
    () =>
      Run.new(
        new Fake((s) => {
          failingJob(s);
          s.flaky = true;
        }),
      ).jobsBesideTheLane(true),
    (run) =>
      Effect.gen(function* () {
        // On its trunk, as the Rust's world's PR is: the lane's rebase keeps its head.
        run.rebase.rebasesOnce = true;
        run.rebase.rebasedAlready();
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[1, 'Held(PrepChecks { waiting: ["ci"] })']]);
        for (let i = 0; i < 10 && run.merged().length === 0; i++) yield* run.tick();
        expect(run.merged()).toEqual([1]);
        expect(run.rebase.fixes).toEqual([]);
        const kinds = yield* run.kinds(1);
        expect(kinds).toContain("rerunning");
        // Getting ready reports the flaky jobs as it lets the PR go, before the lane takes it.
        expect(kinds.indexOf("rerun-passed")).toBeGreaterThan(-1);
        expect(kinds.indexOf("rerun-passed")).toBeLessThan(kinds.indexOf("rebasing"));
        expect(run.gh.state.reran).toHaveLength(1);
      }),
  );

  // The script's fix fails as a fix with no model key does: no fix is published, and the PR is
  // ejected saying why, its failed job run again first.
  test(
    "aJobThatFailsAgainWithoutAModelKeyEjectsWithNoAgent",
    () => Run.new(new Fake(failingJob)).jobsBesideTheLane(true),
    (run) =>
      Effect.gen(function* () {
        run.rebase.fixFails = "no Anthropic API key: one is added in the workspace's settings";
        run.rebase.rebasesOnce = true;
        run.rebase.rebasedAlready();
        for (let i = 0; i < 10 && !run.labels(1).includes("mergeloop:failed"); i++)
          yield* run.tick();
        const kinds = yield* run.kinds(1);
        expect(kinds).toContain("rerunning");
        expect(kinds).toContain("ejected");
        expect(
          run.commentsOn(1).some((c) => c.startsWith("Pushed a fix")),
          "no fix",
        ).toBe(false);
        const said = run.commentsOn(1).at(-1) ?? "";
        expect(said).toContain("required checks failed: ci");
        expect(said).toContain("no Anthropic API key");
      }),
  );
});

describe("a failed job run again off the lane, beyond the Rust's tests", () => {
  // Fair use counts the runs asked of the runner: a rerun asks GitHub, and none of the runner.
  test(
    "aRerunOffTheLaneCountsNothingTowardFairUse",
    () =>
      Run.new(
        new Fake((s) => {
          failingJob(s);
          s.flaky = true;
        }),
      ).jobsBesideTheLane(true),
    (run) =>
      Effect.gen(function* () {
        const counted: Array<string> = [];
        run.billing = {
          gate: () => Effect.succeedNone,
          queued: () => Effect.void,
          jobStarted: (_, id) => Effect.sync(() => void counted.push(id)),
          jobEnded: () => Effect.void,
          jobRefused: () => Effect.void,
        };
        yield* run.tick();
        expect(run.gh.state.reran).toEqual(["pr-1-v0"]);
        expect(counted).toEqual([]);
      }),
  );

  // GitHub takes the ask and never starts the jobs: at two minutes it is a refusal on that head,
  // and the fix is asked.
  test(
    "aRerunOffTheLaneGithubNeverStartsGoesOnToTheFixAfterTwoMinutes",
    () => Run.new(new Fake(failingJob)).jobsBesideTheLane(true),
    (run) =>
      Effect.gen(function* () {
        run.gh.state.rerunNeverStarts = true;
        yield* run.tick();
        expect(yield* run.kinds(1)).toContain("rerunning");
        yield* TestClock.adjust(Duration.subtract(Loop.RERUN_STARTS_WITHIN, Duration.millis(1)));
        yield* run.tick();
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
        yield* TestClock.adjust(Duration.millis(1));
        yield* run.tick();
        expect(yield* run.messages(1, "rerun-failed")).toEqual([
          "GitHub did not start the failed jobs again within 2 minutes",
        ]);
        yield* run.tick();
        expect(run.rebase.fixes).toEqual([["ci"]]);
      }),
  );

  test(
    "aRerunGithubRefusesOffTheLaneGoesOnToTheFixAndIsNotAskedAgain",
    () =>
      Run.new(
        new Fake((s) => {
          failingJob(s);
          s.rerunRefused = Option.some("the App needs `actions: write`");
        }),
      ).jobsBesideTheLane(true),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        yield* run.tick();
        expect(yield* run.messages(1, "rerun-failed")).toEqual(["the App needs `actions: write`"]);
        expect(run.rebase.fixes).toEqual([["ci"]]);
        expect(run.gh.log.filter(([name]) => name === "rerunFailedJobs")).toHaveLength(1);
      }),
  );

  // A step cut once the rerun is asked replays: the run now runs again, and is not asked twice.
  test(
    "aRerunOffTheLaneCutAfterItsAskDoesNotAskAgain",
    () =>
      Run.new(
        new Fake((s) => {
          failingJob(s);
          s.flaky = true;
        }),
      ).jobsBesideTheLane(true),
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
        expect(run.gh.state.reran).toEqual(["pr-1-v0"]);
      }),
  );
});
