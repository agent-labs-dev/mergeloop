import { expect, it } from "@effect/vitest";
import { BillingUnavailable, type QueuedKey } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const keyOf = (k: QueuedKey) => JSON.stringify([k.repo, k.pr, k.enqueue]);

it.effect("stackRequeuedWithNewTopLayerGetsADistinctQueuedKey", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addStack(10 as never, [1 as never, 2 as never], [1 as never, 2 as never]);
      s.pr(1).isDraft = true;
    }),
  );
  const told10: Array<string> = [];
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: (_, __, key) =>
      Effect.sync(() => {
        if (key.pr === 10) told10.push(keyOf(key));
      }),
    jobStarted: () => Effect.void,
    jobRefused: () => Effect.void,
    jobEnded: () => Effect.void,
  };
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      run.gh.state.pr(1).labels = [];
      run.gh.state.pr(2).labels = [];
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      run.gh.state.addPr(3);
      run.gh.state.stacks.set(10 as never, [1 as never, 2 as never, 3 as never]);
      run.gh.state.pr(1).labels = [TRIGGER];
      run.gh.state.pr(2).labels = [TRIGGER];
      run.gh.state.pr(3).stack = Option.some({ number: 10 as never, baseRefName: "main" });
      run.gh.state.pr(3).baseRefName = "pr-2";
      run.gh.state.pr(3).labels = [TRIGGER];
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect(told10).toHaveLength(2);
      expect(new Set(told10).size).toBe(2);
    }),
    run.layer,
  );
});

// Its counterpart: a stack gaining a new top layer between a count that failed and its retry is
// one enqueue, told by one key.
it.effect("stackGainingATopLayerBeforeItsRetryUsesOneKey", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addStack(10 as never, [1 as never, 2 as never], [1 as never, 2 as never]);
      s.pr(1).isDraft = true;
    }),
  );
  const told10: Array<string> = [];
  let failOnce = true;
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: (_, __, key) =>
      Effect.suspend(() => {
        if (key.pr === 10) told10.push(keyOf(key));
        if (failOnce) {
          failOnce = false;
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
      yield* Effect.result(run.tryTick());
      run.gh.state.addPr(3);
      run.gh.state.stacks.set(10 as never, [1 as never, 2 as never, 3 as never]);
      run.gh.state.pr(3).stack = Option.some({ number: 10 as never, baseRefName: "main" });
      run.gh.state.pr(3).baseRefName = "pr-2";
      run.gh.state.pr(3).labels = [TRIGGER];
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect((yield* run.kinds(1)).filter((k) => k === "enqueued")).toHaveLength(1);
      expect(told10).toHaveLength(2);
      expect(new Set(told10).size).toBe(1);
    }),
    run.layer,
  );
});
