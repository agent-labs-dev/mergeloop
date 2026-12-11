// `crates/mergepatrol/src/queue/loop_tests.rs`, test for test, against the step machine: the
// ones the tracer path passes, in the Rust's order. The rest are declared in
// `loopTests.todo.test.ts`, each with the feature it needs.
import { describe, expect } from "@effect/vitest";
import { RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { test } from "../support/conformance.ts";
import { FAILED, Fake, TRIGGER } from "../support/FakeGitHub.ts";
import { Run, seed } from "../support/Run.ts";

const RELEASE = "version: 1\nbranches: [release]\n";

describe("loop_tests", () => {
  test(
    "theQueueLabelsAreCreatedOnce",
    () =>
      Run.new(
        new Fake((s) => {
          s.config = Option.some("version: 1\nlabel: ship\n");
          s.repoLabels = ["ship:priority"];
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        yield* run.tick();
        expect(run.gh.state.repoLabels).toEqual(["ship:priority", "ship", "ship:failed"]);
        // Created once each, and the label the repo had never: the fake fails a label created twice.
        expect(
          run.gh.writes("createLabel").map(([spec]) => (spec as { name: string }).name),
        ).toEqual(["ship", "ship:failed"]);
      }),
  );

  test("aHeldPrWhoseLabelComesOffSaysItLeftTheQueue", heldForReview, (run) =>
    Effect.gen(function* () {
      yield* run.tick();
      expect(run.lastComment().startsWith("On hold: waiting for a required review")).toBe(true);
      run.gh.state.pr(1).labels = [];
      yield* run.tick();
      expect((yield* run.kinds(1)).at(-1)).toBe("dequeued");
      expect(
        run.lastComment().startsWith("Left the queue: the `mergeloop` label was removed."),
      ).toBe(true);
    }),
  );

  test("aHeldPrMergedOutsideMergeloopSaysSo", heldForReview, (run) =>
    Effect.gen(function* () {
      yield* run.tick();
      const s = run.gh.state;
      s.pr(1).state = "MERGED";
      s.merged.push(1);
      s.mergeCommits.set(1, "abc123");
      yield* run.tick();
      expect(run.lastComment()).toBe("Merged outside MergeLoop as abc123.");
      expect((yield* run.kinds(1)).at(-1)).toBe("merged-outside");
    }),
  );

  test(
    "thePrsOfADeletedBranchLeaveItsQueue",
    () =>
      Run.new(
        new Fake((s) => {
          s.addBranch("release");
          s.config = Option.some(RELEASE);
          s.addPr(1);
          s.retarget(1, "release");
          s.pr(1).isDraft = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.laneInto("release")).toEqual(Option.some([1]));
        // Deleting a branch closes the PRs into it.
        run.gh.state.branches.delete("release");
        const pr = run.gh.state.pr(1);
        pr.state = "CLOSED";
        // A closed PR is not among the open ones the snapshot reads.
        pr.labels = [];
        expect(yield* run.tick()).toBe("idle");
        expect(yield* run.exits()).toEqual([[1, "dequeued", "PR 1"]]);
        expect(yield* run.laneInto("release")).toEqual(Option.none());
      }),
  );

  test(
    "thePrsOfABranchTakenOffTheListAreHeld",
    () =>
      Run.new(
        new Fake((s) => {
          s.addBranch("release");
          s.config = Option.some(RELEASE);
          s.addPr(1);
          s.retarget(1, "release");
          s.pr(1).isDraft = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.laneInto("release")).toEqual(Option.some([1]));
        run.gh.state.config = Option.none();
        yield* run.tick();
        expect(yield* run.laneInto("release")).toEqual(Option.none());
        // The default branch's lane ran first, before `release` let the PR go.
        yield* run.tick();
        expect(yield* run.laneInto("main")).toEqual(Option.some([1]));
        expect(yield* run.kinds(1)).toEqual(["enqueued", "held", "dequeued", "enqueued", "held"]);
      }),
  );

  test(
    "anEjectedPrWaitsForItsNewHeadsWorkflowsToFinish",
    () =>
      Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.pr(1).labels = [FAILED];
          // The Rust's fake set the PR's head alone; the re-queue reads the branch's, as a push
          // moves both.
          s.push(1, "new");
          s.required = ["ci", "heavy"];
          s.checks.set("ci", "Passed");
          s.queuedWorkflows.push("new");
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* seed((yield* RepoStore).setLabelHead(1, `retry-checks:${FAILED}`, "old"));
        yield* run.tick();
        expect(run.labels(1)).not.toContain(TRIGGER);
        expect(run.gh.writes("addLabel")).toEqual([]);
      }),
  );
});

/** PR 1 held for a required review, which its comment says. */
function heldForReview(): Run {
  return Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.pr(1).reviewDecision = Option.some("REVIEW_REQUIRED");
    }),
  );
}
