// `loop_tests/exit_head_regression.rs`: an ejection after restarting a rebase judges the author's
// new head.
import { describe, expect } from "@effect/vitest";
import { Loop } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { test } from "../../support/conformance.ts";
import { FAILED, Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

/** Rust's `FailingRebase`. */
const failingRebase = (run: Run, afterPublish: boolean) => {
  run.rebase.custom = (job, gh) => {
    const conflicts = job.task === "rebase" ? job.conflicts : "leave";
    if (afterPublish) {
      run.rebase.rebase(job, conflicts);
      return {
        result: {
          kind: "error",
          reason: "GitHub read failed after the rebase published",
          agentUnavailable: null,
        },
        after: Loop.JOB_ERRORS_FOR,
      };
    }
    if (job.layers.at(-1)?.headRefOid === "author-push") {
      return {
        result: {
          kind: "event",
          event: {
            kind: "RebaseFailed",
            reason: "conflict on the author's new head",
            heads: gh.fetched(job.layers.map((l) => l.number)),
          },
        },
      };
    }
    return { result: run.rebase.rebase(job, conflicts) };
  };
  return run;
};

describe("exit_head_regression", () => {
  test(
    "aRebaseFailureAfterAnAuthorPushRecordsTheNewHead",
    () => {
      const run = failingRebase(Run.onTheLane(new Fake((s) => s.addPr(1))), false);
      run.gh.andThen((s) => {
        s.checksOn.set(s.head(1), new Map([["ci", "Pending"]]));
        s.push(1, "author-push");
      });
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.kinds(1)).toContain("head-moved");
        expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
        expect(run.labels(1)).toEqual([FAILED]);
        // An ejection of an older head must not be what the exit names.
        expect(yield* run.exitHeads()).toEqual([[1, "author-push"]]);
      }),
  );

  test(
    "aJobErrorAfterPublishingRecordsThePublishedHead",
    () => failingRebase(Run.onTheLane(new Fake((s) => s.addPr(1))), true),
    (run) =>
      Effect.gen(function* () {
        // The first error keeps its place; another after the error budget expires ejects it.
        expect(Result.isFailure(yield* run.tryTick())).toBe(true);
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
        const current = run.gh.state.head(1);
        expect(current).toBe("pr-1-r2");
        // The tick's original unit is older than the head the job published.
        expect(yield* run.exitHeads()).toEqual([[1, current]]);
      }),
  );
});
