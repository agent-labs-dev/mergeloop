import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("multiTrunkCutEndingOnReleaseDoesNotDoubleExitSharedPrOnMain", () => {
  const run = Run.new(
    new Fake((s) => {
      s.config = Option.some("version: 1\nbranches: [release]\n");
      s.branches.set("release", "rel-0");
      s.addStack(10, [1, 2], [1, 2]);
      s.pr(1).isDraft = true;
      s.pr(2).isDraft = true;
      s.addStack(20, [3, 4], [3, 4]);
      s.pr(3).baseRefName = "release";
      s.pr(3).stack = Option.some({ number: 20 as never, baseRefName: "release" });
      s.pr(4).stack = Option.some({ number: 20 as never, baseRefName: "release" });
      s.pr(3).isDraft = true;
      s.pr(4).isDraft = true;
      s.addForkPr(9);
      s.pr(9).isDraft = true;
    }),
  );
  run.config = { ...run.config, webhooks: true };
  run.withForksLabeled();
  let failMain = false;
  let cutRelease = false;
  run.onCall = (n, name, args) =>
    Effect.sync(() => {
      if (failMain && name === "pullHead" && args[1] === 9) {
        failMain = false;
        run.gh.state.failNext.push("pullHead");
      }
      if (cutRelease && name === "removeLabel" && args[1] === 5 && args[2] === TRIGGER) {
        cutRelease = false;
        run.fault = { at: n, when: "after" };
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      run.gh.state.stacks.delete(10 as never);
      run.gh.state.pr(2).stack = Option.none();
      run.gh.state.pr(2).state = "CLOSED";
      run.gh.state.pr(2).labels = [];
      run.gh.state.addForkPr(5);
      run.gh.state.stacks.set(20 as never, [1 as never, 3 as never, 4 as never, 5 as never]);
      run.gh.state.pr(1).baseRefName = "release";
      run.gh.state.pr(1).stack = Option.some({ number: 20 as never, baseRefName: "release" });
      run.gh.state.pr(3).baseRefName = "pr-1";
      run.gh.state.pr(5).stack = Option.some({ number: 20 as never, baseRefName: "release" });
      run.gh.state.pr(5).baseRefName = "pr-4";
      failMain = true;
      cutRelease = true;
      // Release takes the stack once main, whose tick failed, lets PR 1 go: a PR is in one lane
      // at a time. Its ejection is cut after its fork layer's label is off.
      for (let i = 0; i < 5 && run.evictions === 0; i++) {
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tryTick();
      }
      expect(run.evictions).toBe(1);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      // Main's exit of its stack, then release's ejection: each enqueue ends once.
      expect((yield* run.exits()).filter(([n]) => n === 1).map(([, o]) => o)).toEqual([
        "dequeued",
        "ejected",
      ]);
    }),
    run.layer,
  );
});
