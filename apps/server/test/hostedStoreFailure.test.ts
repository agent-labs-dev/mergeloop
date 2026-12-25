// A keyed scheduler error does not prove that its wakeup was handled.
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

describe("an alarm whose scheduler cannot handle its wakeup", () => {
  for (const failure of ["read", "commit"] as const) {
    it.effect(`backsOffWhenIts${failure}FailsRatherThanRetryingEverySecond`, () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(10_000);
        const store = yield* Store.RepoStore;
        const queueStore = yield* Store.QueueStore;
        const queue = yield* Effect.provideService(
          Effect.scoped(
            Layer.build(
              Queue.layer(Option.getOrThrow(RepoName.parse("o/r"))).pipe(Layer.provide(doorEnv)),
            ),
          ),
          Store.RepoStore,
          {
            ...store,
            meta: (key) =>
              failure === "read" && key === "steps"
                ? Effect.fail(new Store.StoreError({ message: "cannot read step sequence" }))
                : store.meta(key),
          },
        ).pipe(
          Effect.provideService(Store.QueueStore, {
            ...queueStore,
            consume: (key, at) =>
              failure === "commit"
                ? Effect.fail(new Store.StoreError({ message: "cannot commit wakeup" }))
                : queueStore.consume(key, at),
          }),
          Effect.map((ctx) => Context.get(ctx, Queue)),
        );
        yield* queue.wake;
        const ran = yield* ranAlarm(queue);
        // The wakeup remains due because the scheduler failed before running it.
        expect(yield* queue.nextAlarm).toEqual(Option.some(10_000));
        expect(ran).toMatchObject({ kind: "failed", failure: "unrecorded" });
        expect(alarmAfter(10_000, ran, Option.none()).at).toBe(10_000 + RETRY_FIRST_MS);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
            Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
          ),
        ),
      ),
    );
  }
});
