// A layer that leaves a stack whose job runs is in that stack's entry until the job reads the
// change: a tick in between leaves it there, in one entry, and does not queue it on its own.
import { expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { Loop, Queue } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("aLayerLeavingARunningStackWaitsForItsJob", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addStack(10, [1, 2], [1, 2]);
      s.checksOn.set("pr-2-r1", new Map([["ci", "Pending"]]));
    }),
  );
  return Effect.provide(
    Effect.gen(function* () {
      const q = yield* Queue;
      yield* q.wake;
      for (let i = 0; i < 6; i++) {
        yield* Effect.exit(q.step());
        const next = yield* q.nextAlarm;
        if (Option.isSome(next)) yield* TestClock.setTime(next.value);
      }
      const s = run.gh.state;
      s.stacks.set(10, [1]);
      s.pr(2).stack = Option.none();
      s.pr(2).baseRefName = "main";
      yield* TestClock.adjust(Duration.minutes(1));
      yield* q.wake;
      // Only the tick: the job has not read its stack since.
      yield* Effect.exit(q.step([Loop.laneKey("main")]));
      const lanes = yield* (yield* RepoStore).lanes;
      const holding = lanes.flatMap(({ lane }) =>
        lane.entries.filter((e) => Lane.prs(e).includes(2 as never)),
      );
      expect(holding.length).toBe(1);
    }),
    run.layer,
  );
});
