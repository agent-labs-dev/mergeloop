// The queue's step state: what a replayed step must find as the last commit left it.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { QueueStore } from "../src/QueueStore.ts";
import { RepoStore } from "../src/RepoStore.ts";
import { Stores, T0 } from "./support.ts";

const write = (pr: number, op: unknown, critical = false, trunk = "main") => ({
  trunk: Option.some(trunk),
  pr,
  critical,
  op,
});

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

  it.effect("aJobStartsAndFinishesOnce", () =>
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
      expect(yield* q.addJob(job)).toBe(true);
      // A replayed step finds its job as the first left it.
      expect(yield* q.addJob({ ...job, startedAt: T0 + 5 })).toBe(false);
      expect(Option.map(yield* q.job("j1"), (j) => j.started)).toEqual(Option.some(false));
      yield* q.jobStarted("j1");
      expect(yield* q.finishJob("j1", { event: "Rebased" }, T0 + 3)).toBe(true);
      // A second report, as a timeout racing the result, is dropped.
      expect(yield* q.finishJob("j1", { error: "timed out" }, T0 + 11)).toBe(false);
      expect(yield* q.finishJob("never", {}, T0)).toBe(false);
      const read = yield* q.job("j1");
      expect(Option.map(read, (j) => [j.started, j.startedAt, j.result, j.finishedAt])).toEqual(
        Option.some([true, T0, Option.some({ event: "Rebased" }), Option.some(T0 + 3)]),
      );
      // Pruned once long finished; one still running stays.
      yield* q.addJob({ ...job, id: "j2" });
      expect(yield* q.pruneJobs(T0 + 3)).toBe(0);
      expect(yield* q.pruneJobs(T0 + 4)).toBe(1);
      expect(Option.isSome(yield* q.job("j2"))).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("theOutboxKeepsItsOrderAndRollsBackWithItsStep", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const repo = yield* RepoStore;
      yield* q.enqueue(write(1, { op: 1 }), T0);
      yield* q.enqueue(write(2, { op: 2 }, true), T0);
      const failed = yield* repo
        .transaction(Effect.andThen(q.enqueue(write(3, { op: 3 }), T0), Effect.fail("cut short")))
        .pipe(Effect.flip);
      expect(failed).toBe("cut short");
      const ops = yield* q.outbox(10);
      expect(ops.map((o) => [o.op, o.critical, o.attempts])).toEqual([
        [{ op: 1 }, false, 0],
        [{ op: 2 }, true, 0],
      ]);
      yield* q.retry(ops[1]?.seq ?? 0, T0 + 30);
      yield* q.done(ops[0]?.seq ?? 0);
      expect((yield* q.outbox(10)).map((o) => [o.op, o.attempts, o.nextAt])).toEqual([
        [{ op: 2 }, 1, T0 + 30],
      ]);
      expect((yield* q.outbox(0)).length).toBe(0);
      // A critical write holds its own lane, and every lane's tick, not another lane.
      expect(yield* q.criticalPending(Option.some("main"))).toEqual(Option.some(T0 + 30));
      expect(yield* q.criticalPending(Option.none())).toEqual(Option.some(T0 + 30));
      expect(yield* q.criticalPending(Option.some("release"))).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aFailingJobKeepsItsFirstFailureUntilCleared", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      expect(yield* q.failingSince("main", 1)).toEqual(Option.none());
      yield* q.noteFailing("main", 1, T0);
      yield* q.noteFailing("main", 1, T0 + 100);
      yield* q.noteFailing("release", 1, T0 + 100);
      expect(yield* q.failingSince("main", 1)).toEqual(Option.some(T0));
      expect(yield* q.failingSince("release", 1)).toEqual(Option.some(T0 + 100));
      yield* q.clearFailing("main", 1);
      expect(yield* q.failingSince("main", 1)).toEqual(Option.none());
      expect(yield* q.pruneFailing(T0 + 101)).toBe(1);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aStickyCommentKeepsItsId", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      expect(yield* q.stickyComment(1)).toEqual(Option.none());
      yield* q.setStickyComment(1, 42);
      yield* q.setStickyComment(1, 43);
      expect(yield* q.stickyComment(1)).toEqual(Option.some(43));
    }).pipe(Effect.provide(Stores)),
  );
});
