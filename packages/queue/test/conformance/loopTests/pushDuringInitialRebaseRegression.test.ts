// `loop_tests/push_during_initial_rebase_regression.rs`: an author's push between the sandbox's
// fetch and its failure is not what the rebase judged.
import { describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { test } from "../../support/conformance.ts";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

describe("push_during_initial_rebase_regression", () => {
  test(
    "pushDuringInitialRebaseDoesNotBlameTheUnjudgedFix",
    () => {
      const run = Run.onTheLane(
        new Fake((s) => {
          s.addPr(1);
          s.push(1, "conflicting-head");
        }),
      );
      run.rebase.custom = (job, gh) => {
        const fetched = gh.fetched(job.layers.map((l) => l.number));
        expect(fetched).toEqual(["conflicting-head"]);
        // The author's fix lands after the fetch, before the failure is reported.
        gh.state.push(1, "fixed-head");
        return {
          result: {
            kind: "event",
            event: { kind: "RebaseFailed", reason: "conflict on conflicting-head", heads: fetched },
          },
        };
      };
      return run;
    },
    (run) =>
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("ejected");
        expect(run.gh.state.head(1)).toBe("fixed-head");
        expect(yield* run.exitHeads()).toEqual([[1, "conflicting-head"]]);
      }),
  );
});
