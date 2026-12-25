import { expect, it } from "@effect/vitest";
import { BillingUnavailable, type QueuedKey } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

// Changed: the key has no head now.
const keyOf = (k: QueuedKey) => JSON.stringify([k.repo, k.pr, k.enqueue]);

it.effect("pushBetweenUncommittedBillingQueuedAndReplayStillUsesOneKey", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.pr(1).isDraft = true;
      s.addPr(2);
      s.pr(2).isDraft = true;
    }),
  );
  const told: Array<string> = [];
  let failPr2Once = true;
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: (_, __, key) =>
      Effect.suspend(() => {
        if (key.pr === 1) told.push(keyOf(key));
        if (key.pr === 2 && failPr2Once) {
          failPr2Once = false;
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
      run.gh.state.push(1, "pr-1-v1");
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
      expect((yield* run.kinds(1)).filter((k) => k === "enqueued")).toHaveLength(1);
      expect(new Set(told).size).toBe(1);
    }),
    run.layer,
  );
});
