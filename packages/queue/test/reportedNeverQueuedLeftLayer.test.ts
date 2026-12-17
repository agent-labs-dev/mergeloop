// A fork layer never queued, closed or merged before the cut ejection's replay, gets no exit and no word.
import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

for (const how of ["CLOSED", "MERGED"] as const)
  it.effect(
    `${how === "CLOSED" ? "closed" : "merged"}NeverEnqueuedForkLayerBeforeReplayGetsNoExitOrLeftComment`,
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1, 2]);
          s.pr(1).isDraft = true;
          s.pr(2).isDraft = true;
        }),
      );
      let cut = false;
      let acted = false;
      run.onCall = (n, name, args) =>
        Effect.sync(() => {
          if (!cut && name === "removeLabel" && args[1] === 3 && args[2] === TRIGGER) {
            cut = true;
            run.fault = { at: n, when: "after" };
          } else if (cut && !acted && run.evictions > 0) {
            acted = true;
            run.gh.state.pr(3).state = how;
          }
        });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tryTick();
          run.gh.state.addForkPr(3);
          run.gh.state.stacks.set(10 as never, [1 as never, 2 as never, 3 as never]);
          run.gh.state.pr(3).stack = Option.some({ number: 10 as never, baseRefName: "main" });
          run.gh.state.pr(3).baseRefName = "pr-2";
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tryTick();
          expect(acted).toBe(true);
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tryTick();
          expect((yield* run.exits()).filter(([n]) => n === 3)).toEqual([]);
          expect(run.commentsOn(3)).toEqual([]);
        }),
        run.layer,
      );
    },
  );
