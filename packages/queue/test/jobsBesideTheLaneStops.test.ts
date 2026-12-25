// A job beside the lane whose PR left the queue is asked to stop, and the stop is kept until the
// sandbox took it: a row in the job's place holds the PR, asked again at each tick, and goes at the
// job's deadline at the latest. And the deadlines a job beside the lane ends at, to the millisecond.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady, Loop, QueueConfig, Sandbox } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

/** `ci` fails on PR 1's head. */
const failing = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.checksOn.set(s.head(1 as never), new Map([["ci", "Failed"]]));
};

const rows = Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY));
const stopping = Effect.map(rows, (rs) => rs.filter((r) => r.id.endsWith("/stopping")));

describe("a job beside the lane whose PR left", () => {
  it.effect(
    "is asked again to stop until the sandbox takes it, and its PR gets no job meanwhile",
    () => {
      const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
      run.rebase.lost = true;
      run.rebase.stopsRefused = 1;
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          const [job] = run.rebase.started;
          run.gh.state.pr(1 as PrNumber).labels = [];
          yield* run.tick();
          expect(run.rebase.cancelled, "asked, not taken").toEqual([job]);
          expect(yield* stopping).toHaveLength(1);
          // Queued again: held by the stop, it gets no new job.
          run.gh.state.pr(1 as PrNumber).labels = [TRIGGER];
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tick();
          expect(run.rebase.cancelled, "asked again, and taken").toEqual([job, job]);
          expect(yield* stopping).toEqual([]);
          // Its PR let go: the tick goes on at once.
          const tick = (yield* (yield* QueueStore).wakeups).find((w) => w.key === Loop.TICK);
          expect(tick?.at).toBe(yield* Effect.clockWith((c) => c.currentTimeMillis));
          expect(run.rebase.started, "no job while it may still run").toHaveLength(1);
        }),
        run.layer,
      );
    },
  );

  it.effect("whose stop is never taken lets go of its PR at the job's deadline", () => {
    const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
    run.rebase.lost = true;
    run.rebase.stopsRefused = 1_000;
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        run.gh.state.pr(1 as PrNumber).labels = [];
        yield* run.tick();
        expect(yield* stopping).toHaveLength(1);
        // Past its deadline: the queue's time-out, or the sandbox's own wait where that is longer.
        const timeout = Duration.toMillis((yield* QueueConfig).jobTimeout);
        yield* TestClock.adjust(Math.max(timeout, (yield* Sandbox).waitsMs ?? 0) + 60_000);
        yield* run.tick();
        expect(yield* stopping).toEqual([]);
      }),
      run.layer,
    );
  });

  // Its result had come as it left: nothing of it is taken, for a PR no longer queued.
  it.effect("with its result in has nothing of it taken", () => {
    const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
    run.rebase.delay = Duration.minutes(10);
    run.at(10 * 60_000, (s) => {
      s.pr(1 as PrNumber).labels = [];
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        yield* TestClock.adjust(Duration.minutes(10));
        yield* run.tick();
        const kinds = yield* run.kinds(1);
        expect(kinds).not.toContain("published");
        expect(kinds).not.toContain("prep-left");
      }),
      run.layer,
    );
  });
});

describe("a job beside the lane's deadline", () => {
  it.effect("is to the millisecond: a job lost is not taken for lost a millisecond before", () => {
    const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
    run.rebase.lost = true;
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const timeout = (yield* QueueConfig).jobTimeout;
        yield* TestClock.adjust(Duration.subtract(timeout, Duration.millis(1)));
        yield* run.tick();
        expect(yield* run.messages(1, "prep-left")).toEqual([]);
        yield* TestClock.adjust(Duration.millis(1));
        yield* run.tick();
        expect(yield* run.messages(1, "prep-left")).toEqual(["the job timed out"]);
      }),
      run.layer,
    );
  });

  it.effect("passed before the sandbox took the job says it could not start", () => {
    const run = Run.new(new Fake(failing)).jobsBesideTheLane(true);
    run.rebase.notYet = 1_000;
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const timeout = (yield* QueueConfig).jobTimeout;
        yield* TestClock.adjust(Duration.sum(timeout, Duration.minutes(1)));
        yield* run.tick();
        expect(yield* run.messages(1, "prep-left")).toEqual([
          "the job could not start before its deadline",
        ]);
      }),
      run.layer,
    );
  });
});
