import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("finishedMarkedPrStackedWithQueuedPrDoesNotSpuriouslyDequeueQueuedPr", () => {
  const run = Run.new(
    new Fake((s) => {
      s.required = ["ci"];
      s.addPr(2);
      s.pr(2).isDraft = true;
    }),
  );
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
        run.gh.state.stacks.set(10 as never, [1 as never, 2 as never]);
        run.gh.state.pr(1).stack = Option.some({ number: 10 as never, baseRefName: "main" });
        run.gh.state.pr(2).stack = Option.some({ number: 10 as never, baseRefName: "main" });
        run.gh.state.pr(2).baseRefName = "pr-1";
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      run.gh.state.addForkPr(1);
      run.gh.state.behind.push("pr-1-v0");
      run.gh.state.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
      run.gh.state.pr(1).headRepository = Option.some({
        nameWithOwner: "org/r",
        owner: { kind: "Organization" },
      });
      yield* run.labeled(1, "pr-1-v0");
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect(acted).toBe(true);
      // Changed: the tick that finishes the mark is followed at once by an ordinary one, which ejects
      // the reshaped fork stack as main does (the report's probe on main: ["ejected"]); no spurious
      // `dequeued`.
      expect((yield* run.exits()).filter(([n]) => n === 2).map(([, o]) => o)).toEqual(["ejected"]);
    }),
    run.layer,
  );
});
