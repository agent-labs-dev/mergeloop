// `loop_tests/exit_head_lag_regression.rs`: ejection heads come from the judged branch even
// when the PR API lags.
import { describe, expect } from "@effect/vitest";
import { Loop } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { test } from "../../support/conformance.ts";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

/** Rust's `FailingWithLag`. */
const failingWithLag = (run: Run, afterPublish: boolean) => {
  run.rebase.custom = (job, gh) => {
    if (afterPublish) {
      run.rebase.rebase(job, job.task === "rebase" ? job.conflicts : "leave");
      return {
        result: {
          kind: "error",
          reason: "GitHub read failed after publishing",
          agentUnavailable: null,
        },
      };
    }
    // The real sandbox fetches branch refs, which already show the author's push.
    if (gh.state.head(1) === "author-push") {
      return {
        result: {
          kind: "event",
          event: {
            kind: "RebaseFailed",
            reason: "conflict on author-push",
            heads: gh.fetched([1]),
          },
        },
      };
    }
    return { result: run.rebase.rebase(job, job.task === "rebase" ? job.conflicts : "leave") };
  };
  return run;
};

describe("exit_head_lag_regression", () => {
  test(
    "anErrorAfterPublishingRecordsTheBranchDespiteALaggingPr",
    () =>
      failingWithLag(
        Run.onTheLane(
          new Fake((s) => {
            s.addPr(1);
            s.lagReads = 5;
          }),
        ),
        true,
      ),
    (run) =>
      Effect.gen(function* () {
        expect(Result.isFailure(yield* run.tryTick())).toBe(true);
        yield* TestClock.adjust(Loop.JOB_ERRORS_FOR);
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
        const current = run.gh.state.head(1);
        expect(current).toBe("pr-1-r2");
        // The ejection must judge the published branch, not the lagging PR API.
        expect(yield* run.exitHeads()).toEqual([[1, current]]);
      }),
  );

  test(
    "aRebaseFailureAfterAPushRecordsTheBranchDespiteALaggingPr",
    () => {
      const run = failingWithLag(Run.onTheLane(new Fake((s) => s.addPr(1))), false);
      run.gh.andThen((s) => {
        s.checksOn.set(s.head(1), new Map([["ci", "Pending"]]));
        s.lagReads = 5;
        s.push(1, "author-push");
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.kinds(1)).toContain("head-moved");
        expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
        // Clearing the previous publish must not fall back to a stale PR head.
        expect(yield* run.exitHeads()).toEqual([[1, "author-push"]]);
      }),
  );
});
