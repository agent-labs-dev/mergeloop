import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("F10-545-1: stay(e) in syncLane never duplicates a PR across two lane entries", () => {
  it.effect("path4A_dequeueChunkDoesNotDeferAStackWhoseUnstackedLayerJoins", () => {
    const run = Run.new(
      new Fake((s) => {
        for (let i = 1; i <= 10; i++) s.addPr(pr(i));
        s.addStack(pr(20), [pr(11), pr(12)], [pr(11), pr(12)]);
      }),
    );
    let hold = true;
    run.review = {
      hold: () => (hold ? Effect.succeedSome({ kind: "reviewing" } as const) : Effect.succeedNone),
    };
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        yield* q.wake;
        yield* run.quiet(100);
        for (let i = 1; i <= 10; i++) run.gh.state.pr(pr(i)).labels = [];
        run.gh.state.pr(pr(12)).labels = [];
        run.gh.state.stacks.set(pr(20), [pr(12)]);
        run.gh.state.pr(pr(11)).stack = Option.none();
        run.gh.state.pr(pr(11)).baseRefName = "main";
        yield* TestClock.adjust(Duration.minutes(2));
        yield* q.wake;
        yield* Effect.result(q.step());
        hold = false;
        run.gh.state.addPr(pr(30));
        // Changed from 20 steps: the lane merges one PR at a time, each in about 18 steps here
        // (its rebase, its checks read every 15 s, its merge), so 20 reach #11's merge only.
        for (let i = 0; i < 40; i++) {
          yield* run.results(q);
          yield* Effect.result(q.step());
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
          else yield* TestClock.adjust(Duration.minutes(1));
        }
        expect(run.merged()).toEqual([11, 30]);
      }),
      run.layer,
    );
  });

  it.effect("path4B_syncWhileRunningDoesNotAdmitLayerOfAStackHeldInReadLeft", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addStack(pr(20), [pr(11), pr(12), pr(13)], [pr(11), pr(12), pr(13)]);
        s.required = ["ci"];
        s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        yield* q.wake;
        for (let i = 0; i < 8; i++) {
          yield* run.results(q);
          yield* q.step();
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
        }
        run.gh.state.stacks.set(pr(20), [pr(12), pr(13)]);
        run.gh.state.pr(pr(11)).stack = Option.none();
        run.gh.state.pr(pr(11)).baseRefName = "main";
        run.gh.state.pr(pr(13)).labels = [];
        yield* TestClock.adjust(Duration.minutes(2));
        yield* q.step(["tick"]); // lane:main syncWhileRunning
        run.gh.state.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
        run.gh.state.checks = new Map([["ci", "Passed"]]);
        for (let i = 0; i < 20; i++) {
          yield* run.results(q);
          yield* Effect.result(q.step());
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
          else yield* TestClock.adjust(Duration.minutes(1));
        }
        expect(run.merged()).toEqual([1, 11]);
      }),
      run.layer,
    );
  });
});
