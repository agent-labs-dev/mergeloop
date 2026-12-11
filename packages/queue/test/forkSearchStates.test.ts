// The search's setup must reach its named state before the sequence and final drain.
import { describe, expect, it } from "@effect/vitest";
import { QueueStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vitest";
import { type QueueState, runScenario } from "./support/forkSearch.ts";
import { Run } from "./support/Run.ts";

describe("the fork search's starting states", () => {
  for (const state of ["waiting_lane", "running_checks", "running_merge_pending"] as const) {
    it.effect(state, () =>
      Effect.gen(function* () {
        const quiet = Run.prototype.quiet;
        let observed = false;
        const spy = vi.spyOn(Run.prototype, "quiet").mockImplementation(function (
          this: Run,
          ...args
        ) {
          const run = this;
          return Effect.gen(function* () {
            observed = true;
            // No moves: nothing between the setup and this final drain advances the queue.
            const current = Option.getOrThrow(yield* (yield* QueueStore).run("main"));
            if (state === "waiting_lane") {
              expect(current).toMatchObject({ kind: "job", unit: { number: 2 } });
              expect(yield* run.lane()).toContainEqual([1, "Waiting"]);
            } else if (state === "running_checks") {
              expect(current).toMatchObject({
                kind: "job",
                job: { phase: { AwaitingChecks: expect.anything() } },
                waiting: { kind: "poll" },
              });
            } else {
              expect(current).toMatchObject({ waiting: { kind: "mergeStatus" } });
              expect(run.gh.state.mergeAsks).toBeGreaterThan(0);
            }
            return yield* quiet.apply(run, args);
          });
        });
        try {
          yield* runScenario(state satisfies QueueState, [], { family: "initial states" });
          expect(observed).toBe(true);
        } finally {
          spy.mockRestore();
        }
      }),
    );
  }
});
