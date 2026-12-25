import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("overdueTimedPushesLeaveTheNewestHeadOnGitHub", () => {
  const run = new Run(new Fake((s) => s.addPr(1)));
  run.at(10_000, (s) => s.push(1, "first-push"));
  run.at(20_000, (s) => s.push(1, "second-push"));
  return Effect.gen(function* () {
    // A replay after an eviction can resume after several timed changes were due.
    yield* TestClock.setTime(30_000);
    yield* run.alarms(() => run.scheduled.length === 0);
    expect(run.gh.state.head(1)).toBe("second-push");
  }).pipe(Effect.provide(run.layer));
});

// Two set for one time run in the order they were set.
it.effect("overdueTimedChangesOfOneTimeRunInTheOrderTheyWereSet", () => {
  const run = new Run(new Fake((s) => s.addPr(1)));
  run.at(10_000, (s) => s.push(1, "set-first"));
  run.at(10_000, (s) => s.push(1, "set-second"));
  run.at(5_000, (s) => s.push(1, "earliest"));
  return Effect.gen(function* () {
    yield* TestClock.setTime(30_000);
    yield* run.alarms(() => run.scheduled.length === 0);
    expect(run.gh.state.head(1)).toBe("set-second");
  }).pipe(Effect.provide(run.layer));
});
