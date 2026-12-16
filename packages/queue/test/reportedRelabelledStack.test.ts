import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("aTriggerPutBackOnASurvivingLayerAfterACutStillEndsAsDecided", () => {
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
      // Changed to the stated limit: the replay finishes the ejection it had decided on #1, which is
      // still open; #2, closed, leaves as any PR that left does. #1's comment says to label it again.
      expect(run.labels(1)).toEqual([FAILED]); // was: the trigger kept
      expect((yield* run.exits()).filter(([n]) => n === 1).map(([, o]) => o)).toEqual(["ejected"]); // new
      expect(run.commentsOn(1).at(-1)).toContain(`add \`${TRIGGER}\` again to retry`); // new
      yield* run.tryTick();
      expect(run.merged()).toEqual([]); // was: toContain(1); the person labels it again
    }),
    run.layer,
  );
});
