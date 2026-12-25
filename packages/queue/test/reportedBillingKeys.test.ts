// Billing's enqueue keys as an independent check reported them: a stack queued again, and a PR
// queued three times within one millisecond.
import { expect, it } from "@effect/vitest";
import type { QueuedKey } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("aStackRequeuedAtTheSameHeadGetsANewBillingKey", () => {
  const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [1, 2])));
  const keys: Array<QueuedKey> = [];
  run.billing = {
    gate: () => Effect.succeedSome({ reason: { kind: "no_subscription" }, comment: "Subscribe." }),
    queued: (_, __, key) => Effect.sync(() => void keys.push(key)),
    jobStarted: () => Effect.void,
    jobRefused: () => Effect.void,
    jobEnded: () => Effect.void,
  };
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      yield* TestClock.adjust(Duration.minutes(1));
      run.gh.state.pr(1).labels = [];
      run.gh.state.pr(2).labels = [];
      yield* run.tryTick();
      yield* TestClock.adjust(Duration.minutes(1));
      run.gh.state.pr(1).labels = [TRIGGER];
      run.gh.state.pr(2).labels = [TRIGGER];
      yield* run.tryTick();
      expect(keys).toHaveLength(2);
      expect(keys[1]?.enqueue).not.toEqual(keys[0]?.enqueue);
    }),
    run.layer,
  );
});

it.effect("twoReenqueuesInTheSameMillisecondGetDistinctBillingKeys", () => {
  const run = Run.new(new Fake((s) => s.addPr(1)));
  const keys: Array<QueuedKey> = [];
  run.billing = {
    gate: () => Effect.succeedSome({ reason: { kind: "no_subscription" }, comment: "Subscribe." }),
    queued: (_, __, key) => Effect.sync(() => void keys.push(key)),
    jobStarted: () => Effect.void,
    jobRefused: () => Effect.void,
    jobEnded: () => Effect.void,
  };
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tryTick();
      run.gh.state.pr(1).labels = [];
      yield* run.tryTick();
      run.gh.state.pr(1).labels = [TRIGGER];
      yield* run.tryTick();
      run.gh.state.pr(1).labels = [];
      yield* run.tryTick();
      run.gh.state.pr(1).labels = [TRIGGER];
      yield* run.tryTick();
      expect(keys).toHaveLength(3);
      expect(new Set(keys.map((k) => JSON.stringify(k))).size).toBe(3);
    }),
    run.layer,
  );
});
