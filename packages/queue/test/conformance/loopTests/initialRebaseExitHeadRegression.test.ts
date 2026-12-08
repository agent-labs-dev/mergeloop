// `loop_tests/initial_rebase_exit_head_regression.rs`: a rebase can judge a branch newer than
// the PR API before its first publish.
import { describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { test } from "../../support/conformance.ts";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

describe("initial_rebase_exit_head_regression", () => {
  test(
    "initialRebaseExitHeadRegression",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.addPr(1);
          s.lagReads = 20;
          s.push(1, "author-push");
        }),
      );
      run.rebase.custom = (job, gh) => {
        // The production sandbox fetches the branch before attempting the rebase.
        expect(gh.state.head(1)).toBe("author-push");
        return {
          result: {
            kind: "event",
            event: {
              kind: "RebaseFailed",
              reason: "conflict on author-push",
              heads: gh.fetched(job.layers.map((l) => l.number)),
            },
          },
        };
      };
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
        // A first rebase failure must record the fetched branch, not the stale PR API head.
        expect(yield* run.exitHeads()).toEqual([[1, "author-push"]]);
      }),
  );
});
