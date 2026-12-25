import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { mayProbe, QUEUE_KEY } from "../src/QueueStore.ts";

const Stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

const guard = (devRoutes: boolean) =>
  Effect.gen(function* () {
    return yield* mayProbe(yield* Store.RepoStore, devRoutes);
  });

describe("the store probe", () => {
  it.effect("runs on a dev deploy, on an object that held nothing, and again there", () =>
    Effect.gen(function* () {
      expect(yield* guard(true)).toBeUndefined();
      expect(yield* guard(true)).toBeUndefined();
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("is refused when the dev routes are off", () =>
    Effect.gen(function* () {
      expect(yield* guard(false)).toBe("the dev routes are off");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("is refused on a repo's queue, even one marked the probe's", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      expect(yield* guard(true)).toBeUndefined();
      yield* store.setMeta(QUEUE_KEY, "1/o/r");
      expect(yield* guard(true)).toBe("this object holds a repo's queue");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("is refused on an object holding anything else", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      yield* store.saveLane("main", Lane.emptyLane);
      expect(yield* guard(true)).toBe("this object holds data that is not the probe's");
    }).pipe(Effect.provide(Stores)),
  );
});
