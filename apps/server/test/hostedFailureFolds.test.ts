// Every place an alarm's failures are folded into one answer keeps the rule: the alarm counts as
// having run only if every failure in it was recorded. One the queue could not record makes the
// whole answer unrecorded, whatever came before or after it, and the alarm backs off.
// - `Queue.runDue`, over the alarm's wakeups (`hostedMixedStoreFailure`: a recorded tick, then an
//   unrecorded read or commit; here: an unrecorded commit, then a recorded tick).
// - The tick's step, over its trunks and the delivery after its commit: the same fold
//   (`oneFailure`, in `packages/queue/test/oneFailure.test.ts`, each order).
// - `ranAlarm` and `alarmAfter` read the one answer (`hosted.test.ts`).
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { alarmAfter, RETRY_FIRST_MS, ranAlarm } from "../src/Hosted.ts";
import { doorEnv } from "../src/QueueEnv.ts";

/** The queue over `doorEnv` (its tick fails, recorded), the queue store's calls as `patch` makes them. */
const queueWith = (
  patch: (q: Store.QueueStore["Service"]) => Partial<Store.QueueStore["Service"]>,
) =>
  Effect.gen(function* () {
    const store = yield* Store.RepoStore;
    const queueStore = yield* Store.QueueStore;
    const queue = yield* Effect.scoped(
      Layer.build(
        Queue.layer(Option.getOrThrow(RepoName.parse("o/r"))).pipe(Layer.provide(doorEnv)),
      ),
    ).pipe(
      Effect.provideService(Store.RepoStore, store),
      Effect.provideService(Store.QueueStore, { ...queueStore, ...patch(queueStore) }),
      Effect.map((ctx) => Context.get(ctx, Queue)),
    );
    return { queue, queueStore };
  });

const sqlite = Effect.provide(
  Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
    Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
  ),
);

describe("an alarm's failures, folded into one answer", () => {
  // `runDue`, the other order: the wake step's commit fails first (unrecorded), then the tick
  // fails (recorded). The answer is the unrecorded one.
  it.effect("runDueAnUnrecordedFailureThenARecordedOneBacksOff", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000);
      let blocked = false;
      const { queue, queueStore } = yield* queueWith((q) => ({
        consume: (key, at) =>
          Effect.suspend(() => {
            if (key === "wake") {
              blocked = true;
              return Effect.fail(new Store.StoreError({ message: "cannot commit the wake" }));
            }
            return q.consume(key, at);
          }),
      }));
      // The wake is due first; the tick, which fails recorded, after it.
      yield* queue.wake;
      yield* queueStore.arm("wake", 9_000);
      yield* queueStore.arm("tick", 10_000);
      const ran = yield* ranAlarm(queue);
      expect(blocked).toBe(true);
      expect(ran).toMatchObject({ kind: "failed", failure: "unrecorded" });
      expect(alarmAfter(10_000, ran, Option.none()).at).toBe(10_000 + RETRY_FIRST_MS);
    }).pipe(sqlite),
  );

  // Every failure recorded: the alarm ran, and goes on with its next wakeup.
  it.effect("onlyRecordedFailuresRun", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(10_000);
      const { queue, queueStore } = yield* queueWith(() => ({}));
      yield* queueStore.arm("tick", 10_000);
      const ran = yield* ranAlarm(queue);
      expect(ran.kind).toBe("ran");
    }).pipe(sqlite),
  );
});
