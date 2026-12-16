import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

/** GitHub refuses the next `times` removals of the trigger from PR `pr`. */
const refuseTriggerOff = (run: Run, pr: number, times: number) => {
  let left = times;
  run.onCall = (_, name, args) =>
    Effect.sync(() => {
      if (left > 0 && name === "removeLabel" && args[1] === pr && args[2] === TRIGGER) {
        left -= 1;
        run.gh.state.failNext.push("removeLabel");
      }
    });
};

// A fork stack's ejection whose last trigger removal GitHub refuses on two ticks: between them,
// its first layer lacks the trigger and its second carries it. No read takes the stack in until
// the ejection is finished: each PR is ejected once, and nothing says a label was removed.
it.effect("aStackWhoseEjectionIsUnderWayIsNotReadUntilItIsFinished", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addStack(10, [1, 2], [1, 2]);
      s.pr(2).isCrossRepository = true;
    }),
  );
  run.config = { ...run.config, webhooks: true };
  refuseTriggerOff(run, 2, 2);
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      yield* run.tryTick();
      expect(run.labels(1)).toEqual([FAILED]);
      yield* run.tryTick();
      for (const n of [1, 2]) {
        const kinds = (yield* run.events()).filter(([p]) => p === n).map(([, k]) => k);
        expect(
          kinds.filter((k) => k === "ejected"),
          `#${n}`,
        ).toEqual(["ejected"]);
        expect(run.labels(n), `#${n}`).toEqual([FAILED]);
        expect(run.commentsOn(n).filter((c) => c.startsWith("Left the queue"))).toEqual([]);
      }
    }),
    run.layer,
  );
});
