import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("neverQueuedClosedForkLayerDoesNotGetSpuriousDequeuedExitOrComment", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.pr(1).isDraft = true;
    }),
  );
  let cut = false;
  let closed = false;
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (!cut && name === "removeLabel" && args[1] === 2 && args[2] === TRIGGER) {
        cut = true;
        run.fault = { at: n, when: "after" };
      } else if (cut && !closed && run.evictions > 0) {
        closed = true;
        run.gh.state.pr(2).state = "CLOSED";
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      run.gh.state.addForkPr(2);
      run.gh.state.stacks.set(20 as never, [1 as never, 2 as never]);
      run.gh.state.pr(1).stack = Option.some({ number: 20 as never, baseRefName: "main" });
      run.gh.state.pr(2).stack = Option.some({ number: 20 as never, baseRefName: "main" });
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect(closed).toBe(true);
      expect((yield* run.exits()).filter(([n]) => n === 2)).toEqual([]);
      expect(run.commentsOn(2)).toEqual([]);
    }),
    run.layer,
  );
});
