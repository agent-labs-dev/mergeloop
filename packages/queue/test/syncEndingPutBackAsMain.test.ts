// The stated limit against main: a person puts the trigger back between a cut ejection and the
// next tick, while the ejection's reason still holds (a fork behind its trunk that MergeLoop cannot
// push to). Either way the PR stays out of the queue, unmerged: main leaves it carrying both the
// failed label and the trigger, with nothing recorded or said; the replay here finishes the
// ejection it had decided and its comment says how to queue it again. This test passes on main.
import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("aTriggerPutBackOnAForkStillBlockedLeavesItOutOfTheQueueAsOnMain", () => {
  const run = Run.new(
    new Fake((s) => {
      s.required = ["ci"];
      s.addForkPr(1);
      s.behind.push("pr-1-v0");
      s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
      s.pr(1).headRepository = Option.some({
        nameWithOwner: "org/r",
        owner: { kind: "Organization" },
      });
    }),
  );
  run.withForksLabeled();
  run.replayDelay = 31_000;
  let acted = false;
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (
        run.fault === undefined &&
        name === "removeLabel" &&
        args[1] === 1 &&
        args[2] === TRIGGER
      ) {
        run.fault = { at: n, when: "after" };
      } else if (!acted && run.evictions > 0) {
        acted = true;
        const pr = run.gh.state.pr(1);
        pr.labels = [...pr.labels, TRIGGER];
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      for (let i = 0; i < 4; i++) {
        yield* run.tryTick();
        yield* TestClock.adjust(Duration.minutes(1));
      }
      expect(acted).toBe(true);
      expect(run.labels(1)).toContain(FAILED);
      expect(yield* run.lane()).toEqual([]);
      expect(run.merged()).toEqual([]);
    }),
    run.layer,
  );
});
