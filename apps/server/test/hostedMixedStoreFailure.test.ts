// A handled failure must not hide a later scheduler failure in the same alarm.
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

describe("an alarm with both recorded and unrecorded failures", () => {
  for (const failure of ["read", "commit"] as const) {
    it.effect(`backsOffForTheLater${failure}Failure`, () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(10_000);
        const store = yield* Store.RepoStore;
        const queueStore = yield* Store.QueueStore;
        let blocked = false;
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
              Effect.gen(function* () {
                const value = yield* store.meta(key);
                if (failure === "read" && key === "steps" && Option.contains(value, "1")) {
                  blocked = true;
                  return yield* new Store.StoreError({ message: "cannot read next step sequence" });
                }
                return value;
              }),
          },
        ).pipe(
          Effect.provideService(Store.QueueStore, {
            ...queueStore,
            consume: (key, at) =>
              Effect.suspend(() => {
                if (failure === "commit" && key === "wake") {
                  blocked = true;
                  return Effect.fail(
                    new Store.StoreError({ message: "cannot commit second wakeup" }),
                  );
                }
                return queueStore.consume(key, at);
              }),
          }),
          Effect.map((ctx) => Context.get(ctx, Queue)),
        );
        // Tick sorts first. Its unavailable settings are recorded and its retry is committed.
        yield* queueStore.arm("tick", 10_000);
        yield* queue.wake;
        const ran = yield* ranAlarm(queue);
        expect(blocked).toBe(true);
        expect(yield* store.meta("steps")).toEqual(Option.some("1"));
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
