// Main's own fault, pinned as an expected failure: a PR whose every read finds the alarm's budget
// of GitHub requests spent holds its trunk once a person takes its label off and closes it. The
// sync's own read of the PR as it lets it go (`exitLeft`) spends the budget, so the tick fails each
// time and the PR stays in the lane. To fix after the switch, with `deletedPr` and
// `forkReadFailingInTheSync`: an exit that cannot read the PR still lets it go, from what the lane
// already holds.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

describe("a PR every read of which finds the budget spent", () => {
  it.effect.fails("leavesOnceAPersonUnlabelsAndClosesIt", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addPr(1 as PrNumber);
        s.addPr(2 as PrNumber);
        s.required = ["ci"];
        s.checks.set("ci", "Pending");
      }),
    );
    const tickFor = (minutes: number) =>
      Effect.gen(function* () {
        for (let m = 0; m < minutes; m++) {
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tryTick();
        }
      });
    let inChecks = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "checks" && args[1] === "pr-1-r1") inChecks = true;
        if (inChecks && name === "pullRequest" && args[1] === 1)
          run.gh.state.budgetNext.push("pullRequest");
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => inChecks));
        yield* tickFor(5);
        run.gh.state.pr(1).labels = [];
        run.gh.state.pr(1).state = "CLOSED";
        run.gh.state.checksOn.set("pr-2-r2", new Map([["ci", "Passed"]]));
        run.gh.state.checksOn.set("pr-2-r1", new Map([["ci", "Passed"]]));
        yield* tickFor(60);
        expect(yield* run.lane()).toEqual([]);
        expect(run.merged()).toEqual([2]);
      }),
      run.layer,
    );
  });
});
