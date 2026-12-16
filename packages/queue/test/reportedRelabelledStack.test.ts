import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("finishEndingsDoesNotStripTriggerPutBackOnSurvivingLayerAfterForkLayerClosed", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addStack(10, [1, 2], [1, 2]);
      s.pr(2).isCrossRepository = true;
    }),
  );
  let cut = false;
  let acted = false;
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (!cut && name === "removeLabel" && args[1] === 2 && args[2] === TRIGGER) {
        cut = true;
        run.fault = { at: n, when: "after" };
      } else if (cut && !acted && run.evictions > 0) {
        acted = true;
        run.gh.state.pr(2).state = "CLOSED";
        run.gh.state.pr(1).stack = Option.none();
        run.gh.state.pr(1).labels = [TRIGGER];
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      expect(acted).toBe(true);
      // Changed: the replay records the ejection decided, keeping #1's trigger; #1 joins as a new
      // enqueue from the next read, so it merges on the next tick.
      expect(run.labels(1)).toContain(TRIGGER);
      yield* run.tryTick();
      expect(run.merged()).toContain(1);
    }),
    run.layer,
  );
});
