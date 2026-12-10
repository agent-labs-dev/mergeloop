// The queue's step state: what a replayed step must find as the last commit left it.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { FORK_FAILURES, QueueStore } from "../src/QueueStore.ts";
import { RepoStore } from "../src/RepoStore.ts";
import { Stores, T0 } from "./support.ts";

const write = (pr: number, op: unknown) => ({ pr, op });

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
      yield* q.enqueue(write(2, { op: 2 }), T0);
      const failed = yield* repo
        .transaction(Effect.andThen(q.enqueue(write(3, { op: 3 }), T0), Effect.fail("cut short")))
        .pipe(Effect.flip);
      expect(failed).toBe("cut short");
      const ops = yield* q.outbox(10);
      expect(ops.map((o) => [o.pr, o.op, o.attempts])).toEqual([
        [1, { op: 1 }, 0],
        [2, { op: 2 }, 0],
      ]);
      yield* q.retry(ops[1]?.seq ?? 0, T0 + 30);
      yield* q.done(ops[0]?.seq ?? 0);
      expect((yield* q.outbox(10)).map((o) => [o.op, o.attempts, o.nextAt])).toEqual([
        [{ op: 2 }, 1, T0 + 30],
      ]);
      expect((yield* q.outbox(0)).length).toBe(0);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aWriteTakesThePlaceOfItsPrsFailedWritesOfItsKey", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      yield* q.enqueue({ pr: 1, op: "a", replaces: "comment" }, T0);
      yield* q.enqueue({ pr: 1, op: "body" }, T0);
      yield* q.enqueue({ pr: 1, op: "b", replaces: "comment" }, T0);
      yield* q.enqueue({ pr: 2, op: "other", replaces: "comment" }, T0);
      // `a`, `body` and #2's `other` failed and wait; `b` was never tried. Only `a` is #1's of the
      // key that failed: it alone gives way to `c`.
      for (const e of yield* q.outbox(10)) {
        if (e.op !== "b") yield* q.retry(e.seq, T0 + 30);
      }
      yield* q.enqueue({ pr: 1, op: "c", replaces: "comment" }, T0 + 1);
      expect((yield* q.outbox(10)).map((o) => [o.pr, o.op])).toEqual([
        [1, "body"],
        [1, "b"],
        [2, "other"],
        [1, "c"],
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aPrsWritesGoOutInOrderAndADueOneBehindManyWaitingIsFound", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      // One PR's writes: the second waits for the first, whatever its time.
      yield* q.enqueue(write(1, "first"), T0);
      yield* q.enqueue(write(1, "second"), T0);
      // 300 writes of other PRs waiting on their backoff, then one due.
      for (let n = 10; n < 310; n++) yield* q.enqueue(write(n, "wait"), T0);
      const waiting = yield* q.outbox(1000);
      for (const e of waiting.filter((e) => e.op === "wait")) yield* q.retry(e.seq, T0 + 600);
      yield* q.enqueue(write(400, "due"), T0);
      expect((yield* q.due(T0, 50)).map((e) => e.op)).toEqual(["first", "due"]);
      expect(yield* q.nextWrite).toEqual(Option.some(T0));
      // The first backs off: the second still waits for it, and is not due before it.
      const [first] = yield* q.due(T0, 1);
      yield* q.retry(first?.seq ?? 0, T0 + 900);
      expect((yield* q.due(T0, 50)).map((e) => e.op)).toEqual(["due"]);
      const [due] = yield* q.due(T0, 1);
      yield* q.done(due?.seq ?? 0);
      expect(yield* q.nextWrite).toEqual(Option.some(T0 + 600));
      expect((yield* q.due(T0 + 900, 500)).filter((e) => e.pr === 1).map((e) => e.op)).toEqual([
        "first",
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aForksWaitKeepsItsStartUntilItEndsOrItsPrIsNoLongerLabeled", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      expect(yield* q.forkWait(1)).toEqual(Option.none());
      yield* q.startForkWait(1, T0);
      yield* q.startForkWait(1, T0 + 5);
      yield* q.startForkWait(2, T0 + 1);
      expect(yield* q.forkWait(1)).toEqual(Option.some(T0));
      expect(yield* q.keepForkWaits([2])).toBe(1);
      expect(yield* q.forkWait(1)).toEqual(Option.none());
      yield* q.endForkWait(2);
      expect(yield* q.forkWait(2)).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aMergeIsRememberedUntilItsTimeAndThenForgotten", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      expect(yield* q.mergedRecently(T0)).toEqual([]);
      yield* q.rememberMerged(2, T0 + 10);
      yield* q.rememberMerged(1, T0 + 5);
      // Remembered again, it keeps the later time.
      yield* q.rememberMerged(2, T0 + 3);
      expect(yield* q.mergedRecently(T0)).toEqual([1, 2]);
      expect(yield* q.mergedRecently(T0 + 5)).toEqual([2]);
      expect(yield* q.forgetMerged(T0 + 5)).toBe(1);
      expect(yield* q.mergedRecently(T0)).toEqual([2]);
      expect(yield* q.forgetMerged(T0 + 10)).toBe(1);
      expect(yield* q.mergedRecently(T0)).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aStatusCommentIdGoesDaysAfterItsPrLeftAndStaysIfItCameBack", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const store = yield* RepoStore;
      for (const pr of [1, 2, 3]) {
        yield* q.setStickyComment(pr, 100 + pr);
        yield* store.record(pr, "enqueued", "added", T0);
      }
      const summary = Lane.emptyPrSummary;
      yield* store.recordExit("main", 1, "merged", "s", Option.none(), summary, T0 + 1);
      yield* store.recordExit("main", 2, "merged", "s", Option.none(), summary, T0 + 1);
      // #2 came back since, at the very time it left; #3 never left.
      yield* store.record(2, "enqueued", "again", T0 + 1);
      expect(yield* q.pruneStickyComments(T0 + 10)).toBe(1);
      expect(yield* q.stickyComment(1)).toEqual(Option.none());
      expect(yield* q.stickyComment(2)).toEqual(Option.some(102));
      expect(yield* q.stickyComment(3)).toEqual(Option.some(103));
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

  it.effect("aForksFailuresAreListedAndNeverPrunedByAge", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      yield* q.noteFailing(FORK_FAILURES, 1, T0);
      yield* q.noteFailing(FORK_FAILURES, 2, T0 + 5);
      yield* q.noteFailing("main", 3, T0);
      expect(yield* q.failingUnder(FORK_FAILURES)).toEqual([
        { pr: 1, since: T0 },
        { pr: 2, since: T0 + 5 },
      ]);
      expect(yield* q.pruneFailing(T0 + 1_000)).toBe(1);
      expect(yield* q.failingSince(FORK_FAILURES, 1)).toEqual(Option.some(T0));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aForksSpendCountsForOneLabellingAndNeverGoesBelowNothing", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const spent = Effect.map(
        q.forkSpent(1),
        Option.map((r) => [r.labelled, r.spent]),
      );
      // Without a labelling, nothing to add to.
      yield* q.spendFork(1, Option.none(), 1);
      expect(yield* q.forkSpent(1)).toEqual(Option.none());
      yield* q.spendFork(1, Option.some(T0), 1);
      yield* q.spendFork(1, Option.none(), 1);
      yield* q.spendFork(1, Option.some(T0), 1);
      expect(yield* spent).toEqual(Option.some([T0, 3]));
      // Given back, never below nothing.
      yield* q.spendFork(1, Option.none(), -5);
      expect(yield* spent).toEqual(Option.some([T0, 0]));
      // Another labelling starts it again.
      yield* q.spendFork(1, Option.some(T0), 4);
      yield* q.spendFork(1, Option.some(T0 + 9), 1);
      expect(yield* spent).toEqual(Option.some([T0 + 9, 1]));
      expect(yield* q.failingSince(FORK_FAILURES, 1)).toEqual(Option.some(T0 + 9));
      expect(yield* q.pruneFailing(T0 + 1_000_000)).toBe(0);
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
