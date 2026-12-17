import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("cutForkStackEndingDoesNotSilentlyDropUnmarkedPrInReshapedQueuedEntry", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addStack(10, [1, 2], [1, 2]);
      s.pr(1).isDraft = true;
      s.pr(2).isDraft = true;
    }),
  );
  let cut = false;
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (!cut && name === "removeLabel" && args[1] === 3 && args[2] === TRIGGER) {
        cut = true;
        run.fault = { at: n, when: "after" };
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      run.gh.state.addForkPr(3);
      run.gh.state.stacks.delete(10 as never);
      run.gh.state.stacks.set(20 as never, [1 as never, 3 as never]);
      run.gh.state.pr(1).stack = Option.some({ number: 20 as never, baseRefName: "main" });
      run.gh.state.pr(3).stack = Option.some({ number: 20 as never, baseRefName: "main" });
      run.gh.state.pr(2).stack = Option.none();
      run.gh.state.pr(2).state = "CLOSED";
      run.gh.state.pr(2).labels = [];
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect((yield* run.exits()).filter(([n]) => n === 2).map(([, o]) => o)).toEqual(["dequeued"]);
    }),
    run.layer,
  );
});

it.effect("uncutMultiTrunkForkStackEndingDoesNotWipeReleaseEntryHoldingUnmarkedPr", () => {
  const run = Run.new(
    new Fake((s) => {
      s.config = Option.some("version: 1\nbranches: [release]\n");
      s.branches.set("release", "rel-0");
      s.addStack(10, [1, 2], [1, 2]);
      s.pr(1).baseRefName = "release";
      s.pr(1).stack = Option.some({ number: 10 as never, baseRefName: "release" });
      s.pr(2).stack = Option.some({ number: 10 as never, baseRefName: "release" });
      s.pr(1).isDraft = true;
      s.pr(2).isDraft = true;
    }),
  );
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      run.gh.state.addForkPr(3);
      run.gh.state.stacks.delete(10 as never);
      run.gh.state.stacks.set(20 as never, [1 as never, 3 as never]);
      run.gh.state.pr(1).baseRefName = "main";
      run.gh.state.pr(1).stack = Option.some({ number: 20 as never, baseRefName: "main" });
      run.gh.state.pr(3).stack = Option.some({ number: 20 as never, baseRefName: "main" });
      run.gh.state.pr(2).stack = Option.none();
      run.gh.state.pr(2).state = "CLOSED";
      run.gh.state.pr(2).labels = [];
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect((yield* run.exits()).filter(([n]) => n === 2).map(([, o]) => o)).toEqual(["dequeued"]);
    }),
    run.layer,
  );
});
