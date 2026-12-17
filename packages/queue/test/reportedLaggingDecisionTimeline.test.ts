import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { FAILED, Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("laggingTimelineAtDecisionTimeDoesNotCauseFalseRelabellingAndDoubleEjection", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addStack(10, [1, 2], [1, 2]);
      s.pr(2).isCrossRepository = true;
      s.laggingTimelines.set(1, [[], 1]);
    }),
  );
  let cut = false;
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (!cut && name === "addLabel" && args[1] === 1 && args[2] === FAILED) {
        cut = true;
        run.fault = { at: n, when: "after" };
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      const exits1 = (yield* run.exits()).filter(([n]) => n === 1);
      expect(run.labels(1)).toEqual([FAILED]);
      expect(exits1.map(([, o]) => o)).toEqual(["ejected"]);
    }),
    run.layer,
  );
});
