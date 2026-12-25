// Deliberately losing the budget must be detected independently by the search's receipts.
import { describe, expect, it } from "@effect/vitest";
import { Loop } from "@mergeloop/queue";
import { FORK_FAILURES, QueueStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import { MIN, runScenario } from "./support/forkSearch.ts";
import { Run, seed } from "./support/Run.ts";

describe("the fork search's spend oracle", () => {
  for (const relabel of [false, true]) {
    it.effect(`anOverrunOfOneLabellingIsDetected_relabel_${relabel}`, () =>
      Effect.gen(function* () {
        const quiet = Run.prototype.quiet;
        let rebases = 0;
        const spy = vi.spyOn(Run.prototype, "quiet").mockImplementation(function (
          this: Run,
          ...args
        ) {
          const run = this;
          return Effect.gen(function* () {
            const q = yield* QueueStore;
            const head = run.gh.state.head(1);
            run.gh.state.behind = [head];
            run.gh.state.checksOn.set(head, new Map([["ci", "Failed"]]));
            run.rebase.custom = () => {
              rebases += 1;
              return { result: { kind: "error", reason: "push refused", agentUnavailable: null } };
            };
            // Simulate a regression that loses spent between attempts. These are real jobs
            // and rebases, all under the last labelling, with no further label changes.
            for (let i = 0; i <= Loop.FORK_SPEND / 2; i++) {
              yield* seed(q.clearFailing(FORK_FAILURES, 1));
              yield* TestClock.adjust(MIN);
              yield* run.tryTick();
            }
            run.rebase.custom = (job) => ({ result: run.rebase.rebase(job, "leave") });
            run.gh.state.checksOn.set(head, new Map([["ci", "Passed"]]));
            return yield* quiet.apply(run, args);
          });
        });
        try {
          const result = yield* runScenario(
            "not_queued",
            relabel ? ["U_now", "wait_31s", "L_now"] : [],
            { family: "spend oracle" },
          );
          expect(rebases * 2).toBeGreaterThan(Loop.FORK_SPEND);
          expect(result?.kind).toBe("cost");
        } finally {
          spy.mockRestore();
        }
      }),
    );
  }
});
