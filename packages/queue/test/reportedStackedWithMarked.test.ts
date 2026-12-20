import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("queuedPrStackedWithMarkedPrIsNotFalselyDequeuedByPendingFilter", () => {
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
      s.addPr(2);
      s.pr(2).isDraft = true;
    }),
  );
  run.withForksLabeled();
  let refuseOnce = false;
  run.onCall = (_, name, args) =>
    Effect.sync(() => {
      if (refuseOnce && name === "removeLabel" && args[1] === 1 && args[2] === TRIGGER) {
        refuseOnce = false;
        run.gh.state.failNext.push("removeLabel");
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      refuseOnce = true;
      yield* run.tryTick();
      run.gh.state.stacks.set(20 as never, [1 as never, 2 as never]);
      run.gh.state.pr(1).stack = Option.some({ number: 20 as never, baseRefName: "main" });
      run.gh.state.pr(2).stack = Option.some({ number: 20 as never, baseRefName: "main" });
      refuseOnce = true;
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect((yield* run.exits()).filter(([n]) => n === 2 || n === 20)).toEqual([]);
    }),
    run.layer,
  );
});
