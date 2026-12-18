// One step of a queue job's at a time (`memoryJobLock`): two steps of one job wait in turn; two
// jobs' steps do not wait on each other.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { memoryJobLock } from "../src/jobLock.ts";

const stepping = (order: Array<string>, name: string) =>
  Effect.gen(function* () {
    order.push(`${name} in`);
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    order.push(`${name} out`);
  });

describe("a lock per queue job", () => {
  it.effect("runs two steps of one job made at once one after the other", () =>
    Effect.gen(function* () {
      const lock = memoryJobLock();
      const order: Array<string> = [];
      yield* Effect.all(
        [lock.exclusively("j", stepping(order, "a")), lock.exclusively("j", stepping(order, "b"))],
        { concurrency: 2 },
      );
      expect(order).toEqual(["a in", "a out", "b in", "b out"]);
    }),
  );

  it.effect("lets two jobs' steps run at once, and a failed step free the job's lock", () =>
    Effect.gen(function* () {
      const lock = memoryJobLock();
      const order: Array<string> = [];
      yield* Effect.all(
        [lock.exclusively("j", stepping(order, "a")), lock.exclusively("k", stepping(order, "b"))],
        { concurrency: 2 },
      );
      expect(order.slice(0, 2)).toEqual(["a in", "b in"]);
      yield* Effect.exit(lock.exclusively("j", Effect.fail("down")));
      expect(yield* lock.exclusively("j", Effect.succeed("next"))).toBe("next");
    }),
  );
});
