import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("labelsRefusedAfterFirstLayerTriggerRemovedKeepsEndingMark", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addStack(10, [1, 2], [1, 2]);
      s.pr(2).isCrossRepository = true;
    }),
  );
  run.config = { ...run.config, webhooks: true };
  let failedSecond = false;
  run.onCall = (_, name, args) =>
    Effect.sync(() => {
      if (!failedSecond && name === "removeLabel" && args[1] === 2 && args[2] === TRIGGER) {
        failedSecond = true;
        run.gh.state.failNext.push("removeLabel");
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      run.gh.state.pr(2).labels = [FAILED];
      yield* run.tryTick();
      expect(run.labels(1)).toEqual([FAILED]);
      expect((yield* run.exits()).filter(([n]) => n === 1).map(([, o]) => o)).toEqual(["ejected"]);
    }),
    run.layer,
  );
});
