// The tick's step folds its trunks' failures and the delivery after its commit into one answer
// (`oneFailure`): a trunk's failure is recorded with the tick, and a delivery that fails after it
// is not, so the step's failure is unrecorded, and the alarm backs off rather than take it for run.
import { expect, it } from "@effect/vitest";
import { Loop, Queue, type StepFailed } from "@mergeloop/queue";
import { QueueStore, StoreError } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { Fake } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

it.effect("aTicksRecordedTrunkFailureThenAFailedDeliveryIsUnrecorded", () => {
  const run = Run.new(new Fake((s) => s.addPr(1)));
  // The trunk's job cannot read its branch rules: the trunk fails, recorded with the tick.
  run.gh.state.failNext.push("branchRules");
  let ticked = false;
  let blocked = false;
  run.queueStore = (q) => ({
    consume: (key, at) =>
      Effect.map(q.consume(key, at), (r) => {
        if (key === "tick") ticked = true;
        return r;
      }),
    // Once the tick has committed, the outbox cannot be read: the delivery after it fails.
    due: (now, n) =>
      Effect.suspend(() => {
        if (!ticked) return q.due(now, n);
        blocked = true;
        return Effect.fail(new StoreError({ message: "cannot read the outbox" }));
      }),
  });
  return Effect.provide(
    Effect.gen(function* () {
      const queue = yield* Queue;
      yield* seed((yield* QueueStore).arm(Loop.TICK, 0));
      // The tick's one step, alone: `runDue`'s own fold would hide this one's.
      const ran = yield* Effect.result(queue.step());
      expect(ticked && blocked).toBe(true);
      expect(Result.isFailure(ran)).toBe(true);
      const failure = (ran as Result.Failure<unknown, StepFailed>).failure;
      expect(failure.key).toBe("tick");
      expect(failure.recorded).toBe(false);
    }),
    run.layer,
  );
});
