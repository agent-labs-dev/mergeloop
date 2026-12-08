// The queue's step state: what a replayed step must find as the last commit left it.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { QueueStore } from "../src/QueueStore.ts";
import { RepoStore } from "../src/RepoStore.ts";
import { Stores, T0 } from "./support.ts";

describe("QueueStore", () => {
  it.effect("theEarliestWakeupIsTheAlarm", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      expect(yield* q.nextWakeup).toEqual(Option.none());
      yield* q.arm("tick", T0 + 60);
      yield* q.arm("lane:main", T0 + 15);
      expect(yield* q.nextWakeup).toEqual(Option.some(T0 + 15));
      // A step replaces its own timer, later too.
      yield* q.arm("lane:main", T0 + 90);
      expect(yield* q.nextWakeup).toEqual(Option.some(T0 + 60));
      // Another entry point never puts one off.
      yield* q.armBy("tick", T0 + 120);
      yield* q.armBy("lane:main", T0 + 1);
      expect(yield* q.wakeups).toEqual([
        { key: "lane:main", at: T0 + 1 },
        { key: "tick", at: T0 + 60 },
      ]);
      // A step takes the wakeup it ran for, unless it was set again meanwhile.
      yield* q.consume("tick", T0 + 59);
      yield* q.consume("lane:main", T0 + 1);
      expect((yield* q.wakeups).map((w) => w.key)).toEqual(["tick"]);
      yield* q.arm("lane:main", T0 + 1);
      yield* q.disarm("lane:main");
      expect((yield* q.wakeups).map((w) => w.key)).toEqual(["tick"]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aRunIsTheLanesUntilDeleted", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      expect(yield* q.run("main")).toEqual(Option.none());
      expect(yield* q.saveRun("main", { phase: "a" })).toBe(1);
      expect(yield* q.saveRun("main", { phase: "b" })).toBe(2);
      expect(yield* q.run("main")).toEqual(Option.some({ phase: "b" }));
      expect(yield* q.runs).toEqual(["main"]);
      yield* q.deleteRun("main");
      expect(yield* q.run("main")).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aJobStartsAndReportsOnce", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const job = {
        id: "j1",
        trunk: "main",
        pr: 7,
        spec: { task: "rebase" },
        startedAt: T0,
        deadline: T0 + 10,
      };
      expect(yield* q.startJob(job)).toBe(true);
      // A replayed start attaches to the same job.
      expect(yield* q.startJob({ ...job, startedAt: T0 + 5 })).toBe(false);
      expect(yield* q.finishJob("j1", { event: "Rebased" }, T0 + 3)).toBe(true);
      // A second report, as a timeout racing the result, is dropped.
      expect(yield* q.finishJob("j1", { error: "timed out" }, T0 + 11)).toBe(false);
      expect(yield* q.finishJob("never", {}, T0)).toBe(false);
      const read = yield* q.job("j1");
      expect(Option.map(read, (j) => [j.startedAt, j.result])).toEqual(
        Option.some([T0, Option.some({ event: "Rebased" })]),
      );
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("theOutboxKeepsItsOrderAndRollsBackWithItsStep", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const repo = yield* RepoStore;
      yield* q.enqueue({ op: 1 }, T0);
      yield* q.enqueue({ op: 2 }, T0);
      const failed = yield* repo
        .transaction(Effect.andThen(q.enqueue({ op: 3 }, T0), Effect.fail("cut short")))
        .pipe(Effect.flip);
      expect(failed).toBe("cut short");
      const ops = yield* q.outbox;
      expect(ops.map((o) => o.op)).toEqual([{ op: 1 }, { op: 2 }]);
      yield* q.done(ops[0]?.seq ?? 0);
      expect((yield* q.outbox).map((o) => o.op)).toEqual([{ op: 2 }]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aFailingJobKeepsItsFirstFailureUntilCleared", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      expect(yield* q.failing("main", 1, T0)).toBe(T0);
      expect(yield* q.failing("main", 1, T0 + 100)).toBe(T0);
      expect(yield* q.failing("release", 1, T0 + 100)).toBe(T0 + 100);
      yield* q.clearFailing("main", 1);
      expect(yield* q.failing("main", 1, T0 + 200)).toBe(T0 + 200);
    }).pipe(Effect.provide(Stores)),
  );
});
