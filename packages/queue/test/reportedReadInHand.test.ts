import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("aRelabellingAnyReadShowsStillEndsAsDecided", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addForkPr(1);
      s.pr(1).isDraft = true;
    }),
  );
  run.config = { ...run.config, webhooks: true };
  run.withForksLabeled();
  let cut = false;
  let acted = false;
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (!cut && name === "removeLabel" && args[1] === 1 && args[2] === TRIGGER) {
        cut = true;
        run.fault = { at: n, when: "after" };
      } else if (cut && !acted && run.evictions > 0) {
        acted = true;
        run.gh.state.freeze(1, 1);
        run.gh.state.pr(1).labels = [TRIGGER];
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      run.gh.state.push(1, "pr-1-v1");
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect(acted).toBe(true);
      // Changed to the stated limit: the drop decided is finished, whatever a read shows.
      expect(run.labels(1)).toEqual([]); // was: toContain(TRIGGER)
    }),
    run.layer,
  );
});
