import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { FAILED, Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("miscountedShortWindowOnReplayDoesNotFalselyTreatOriginalLabelAsRelabelling", () => {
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
  let cut = false;
  let injected = false;
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (!cut && name === "addLabel" && args[1] === 1 && args[2] === FAILED) {
        cut = true;
        run.fault = { at: n, when: "before" };
      } else if (cut && !injected && run.evictions > 0) {
        injected = true;
        run.gh.state.miscounted.set(1, 1);
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect(run.labels(1)).toEqual([FAILED]);
      expect((yield* run.exits()).filter(([n]) => n === 1).map(([, o]) => o)).toEqual(["ejected"]);
    }),
    run.layer,
  );
});
