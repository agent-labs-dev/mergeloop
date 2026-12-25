import { expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect(
  "undecidedOfClosesTransitivelySoPrIsNotDuplicatedInLaneOrMissingMergedOutsideExit",
  () => {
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
        s.addStack(20, [2, 3], [2, 3]);
        s.pr(2).isDraft = true;
        s.pr(3).isDraft = true;
      }),
    );
    run.withForksLabeled();
    let refusals = 0;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (refusals > 0 && name === "removeLabel" && args[1] === 1 && args[2] === TRIGGER) {
          refusals -= 1;
          run.gh.state.failNext.push("removeLabel");
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        refusals = 1;
        yield* run.tryTick();
        run.gh.state.stacks.delete(20 as never);
        run.gh.state.stacks.set(10 as never, [1 as never, 2 as never]);
        run.gh.state.pr(1).stack = Option.some({ number: 10 as never, baseRefName: "main" });
        run.gh.state.pr(2).stack = Option.some({ number: 10 as never, baseRefName: "main" });
        run.gh.state.pr(3).stack = Option.none();
        run.gh.state.pr(3).baseRefName = "main";
        refusals = 1;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tryTick();
        const laneAfterT2 = yield* run.lane();
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tryTick();
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tryTick();
        run.gh.state.pr(3).state = "MERGED";
        run.gh.state.pr(3).labels = [];
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tryTick();
        expect(laneAfterT2.map(([n]) => n)).not.toEqual([20, 3]);
        expect((yield* run.exits()).filter(([n]) => n === 3).map(([, o]) => o)).toContain(
          "merged-outside",
        );
      }),
      run.layer,
    );
  },
);
