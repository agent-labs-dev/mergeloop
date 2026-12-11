import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

describe("a stack's asynchronous merge", () => {
  for (const recovery of [false, true]) {
    it.effect(`does not report a detached open layer as merged (recovery=${recovery})`, () => {
      const run = Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1, 2]);
          s.mergePending = 1;
        }),
      );
      let polls = 0;
      run.onCall = (_, name) =>
        Effect.sync(() => {
          if (name !== "mergeStatus") return;
          polls += 1;
          if (recovery && polls === 1) {
            // A failed poll transfers the pending merge to a persisted resume run.
            run.gh.state.failNext.push("mergeStatus");
            return;
          }
          // While the accepted merge is pending, the author removes the lower layer
          // from the stack. GitHub completes the merge of the recorded top only.
          const s = run.gh.state;
          s.stacks.set(10, [2]);
          s.pr(1).stack = Option.none();
          s.pr(2).baseRefName = "main";
        });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tryTick();
          expect(run.merged()).toEqual([2]);
          expect(run.gh.state.pr(1).state).toBe("OPEN");
          expect(
            (yield* run.exits()).filter(([n, outcome]) => n === 1 && outcome === "merged"),
          ).toEqual([]);
          expect(run.labels(1)).toContain(TRIGGER);
        }),
        run.layer,
      );
    });
  }
});
