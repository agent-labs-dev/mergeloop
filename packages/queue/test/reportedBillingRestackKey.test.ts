import { expect, it } from "@effect/vitest";
import { BillingUnavailable, type QueuedKey } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

// Changed: the key has no head now.
const keyOf = (k: QueuedKey) => JSON.stringify([k.repo, k.pr, k.enqueue]);

it.effect("stackGainingPreviouslyEnqueuedBottomLayerBeforeReplayUsesOneKey", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(3);
      s.pr(3).isDraft = true;
    }),
  );
  const told10: Array<string> = [];
  let failPr4Once = false;
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: (_, __, key) =>
      Effect.suspend(() => {
        if (key.pr === 10) told10.push(keyOf(key));
        if (key.pr === 4 && failPr4Once) {
          failPr4Once = false;
          return Effect.fail(new BillingUnavailable({ reason: "blip" }));
        }
        return Effect.void;
      }),
    jobStarted: () => Effect.void,
    jobRefused: () => Effect.void,
    jobEnded: () => Effect.void,
  };
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      run.gh.state.pr(3).labels = [];
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      run.gh.state.addStack(10 as never, [1 as never, 2 as never], [1 as never, 2 as never]);
      run.gh.state.pr(1).isDraft = true;
      run.gh.state.addPr(4);
      run.gh.state.pr(4).isDraft = true;
      failPr4Once = true;
      yield* TestClock.adjust(Duration.minutes(1));
      yield* Effect.result(run.tryTick());
      run.gh.state.stacks.set(10 as never, [3 as never, 1 as never, 2 as never]);
      run.gh.state.pr(3).stack = Option.some({ number: 10 as never, baseRefName: "main" });
      run.gh.state.pr(3).labels = [TRIGGER];
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect((yield* run.kinds(2)).filter((k) => k === "enqueued")).toHaveLength(1);
      expect(new Set(told10).size).toBe(1);
    }),
    run.layer,
  );
});

// Its counterpart: a stack losing its bottom layer between a count that failed and its retry keeps
// its key, its top's last enqueue unchanged.
it.effect("stackLosingItsBottomLayerBeforeReplayUsesOneKey", () => {
  const run = Run.new(new Fake(() => {}));
  const told10: Array<string> = [];
  let failPr4Once = false;
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: (_, __, key) =>
      Effect.suspend(() => {
        if (key.pr === 10) told10.push(keyOf(key));
        if (key.pr === 4 && failPr4Once) {
          failPr4Once = false;
          return Effect.fail(new BillingUnavailable({ reason: "blip" }));
        }
        return Effect.void;
      }),
    jobStarted: () => Effect.void,
    jobRefused: () => Effect.void,
    jobEnded: () => Effect.void,
  };
  return Effect.provide(
    Effect.gen(function* () {
      run.gh.state.addStack(
        10 as never,
        [3 as never, 1 as never, 2 as never],
        [3 as never, 1 as never, 2 as never],
      );
      run.gh.state.pr(3).isDraft = true;
      run.gh.state.addPr(4);
      run.gh.state.pr(4).isDraft = true;
      failPr4Once = true;
      yield* Effect.result(run.tryTick());
      run.gh.state.stacks.set(10 as never, [1 as never, 2 as never]);
      run.gh.state.pr(3).stack = Option.none();
      run.gh.state.pr(3).labels = [];
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect((yield* run.kinds(2)).filter((k) => k === "enqueued")).toHaveLength(1);
      expect(new Set(told10).size).toBe(1);
    }),
    run.layer,
  );
});
