// `loop_tests/status_comment_regression.rs`: a stack's queue entry can survive individual layers
// joining or leaving.
import { describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { test } from "../../support/conformance.ts";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

const MIN = 60_000;

describe("status_comment_regression", () => {
  test(
    "aLayerMergedOutsideTheQueueGetsAFinalCommentWhileItsStackStays",
    () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1, 2]);
          s.pr(1).isDraft = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.commentsOn(2).at(-1)).toMatch(/^On hold:/);
        // The stack endpoint returns only open layers, as `GitHub.stackLayers` does.
        const s = run.gh.state;
        s.pr(2).state = "MERGED";
        s.merged.push(2);
        s.mergeCommits.set(2, "outside-sha");
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[10, "Held(Layer { number: 1, hold: Draft })"]]);
        expect(run.commentsOn(2).at(-1)).toBe("Merged outside MergeLoop as outside-sha.");
      }),
  );

  test(
    "aNewLayerGetsAStatusCommentWhenItJoinsAnAlreadyHeldStack",
    () =>
      Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1]);
          s.pr(1).isDraft = true;
        }),
      ),
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        const s = run.gh.state;
        s.addPr(3);
        const pr = s.pr(3);
        pr.labels = [];
        pr.baseRefName = "pr-2";
        pr.stack = Option.some({ number: 10, baseRefName: "main" });
        s.stacks.get(10)?.push(3);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[10, "Held(Layer { number: 1, hold: Draft })"]]);
        expect(
          run.commentsOn(3).length,
          "the new layer is queued but has no status comment",
        ).toBeGreaterThan(0);
      }),
  );
});
