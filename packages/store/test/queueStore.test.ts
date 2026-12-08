// The queue's step state: what a replayed step must find as the last commit left it.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { QueueStore } from "../src/QueueStore.ts";
import { RepoStore } from "../src/RepoStore.ts";
import { Stores, T0 } from "./support.ts";

const write = (pr: number, op: unknown, critical = false, trunk = "main", group = `g${pr}`) => ({
  trunk: Option.some(trunk),
  pr,
  group,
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
      // A lane's critical write holds that lane, not another, nor the repo's tick.
      expect(yield* q.criticalPending(Option.some("main"))).toEqual(Option.some(T0 + 30));
      expect(yield* q.criticalPending(Option.none())).toEqual(Option.none());
      expect(yield* q.criticalPending(Option.some("release"))).toEqual(Option.none());
      yield* q.enqueue({ ...write(5, { op: 5 }, true), trunk: Option.none() }, T0);
      expect(yield* q.criticalPending(Option.none())).toEqual(Option.some(T0));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("theWritesDueAreTheFirstOfTheirKindHoweverManyWait", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      // A PR's writes of a decision: a label removal, a label added, the comment that says so.
      yield* q.enqueue(write(1, "remove", true, "main", "d1"), T0);
      yield* q.enqueue(write(1, "add", true, "main", "d1"), T0);
      yield* q.enqueue(write(1, "said", false, "main", "d1"), T0);
      // 300 comments of other PRs waiting on their backoff, then one due.
      for (let n = 10; n < 310; n++) yield* q.enqueue(write(n, "wait"), T0);
      const waiting = yield* q.outbox(1000);
      for (const e of waiting.filter((e) => e.op === "wait")) yield* q.retry(e.seq, T0 + 600);
      yield* q.enqueue(write(400, "due"), T0);
      const ops = (yield* q.due(T0, 50)).map((e) => e.op);
      // The removal first; the add waits for it, the comment for both; and the due write behind
      // the waiting ones is found.
      expect(ops).toEqual(["remove", "due"]);
      expect(yield* q.nextWrite).toEqual(Option.some(T0));
      const [remove] = yield* q.due(T0, 1);
      // Given up, the rest of its decision goes with it; other PRs' writes stay.
      expect(yield* q.abandon("d1", remove?.seq ?? 0)).toBe(2);
      yield* q.done(remove?.seq ?? 0);
      expect((yield* q.due(T0, 50)).map((e) => e.op)).toEqual(["due"]);
      expect(yield* q.nextWrite).toEqual(Option.some(T0));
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
      // #2 came back since; #3 never left.
      yield* store.record(2, "enqueued", "again", T0 + 2);
      expect(yield* q.pruneStickyComments(T0 + 10)).toBe(1);
      expect(yield* q.stickyComment(1)).toEqual(Option.none());
      expect(yield* q.stickyComment(2)).toEqual(Option.some(102));
      expect(yield* q.stickyComment(3)).toEqual(Option.some(103));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("labelHeadsUnderAPrefixGoForPrsNotKept", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const store = yield* RepoStore;
      yield* store.setLabelHead(1, "retry-checks:f", "a");
      yield* store.setLabelHead(2, "retry-checks:f", "b");
      yield* store.setLabelHead(2, "mergeloop", "c");
      expect(yield* q.pruneLabelHeads("retry-checks:", [1])).toBe(1);
      expect(yield* store.labelHead(1, "retry-checks:f")).toEqual(Option.some("a"));
      expect(yield* store.labelHead(2, "retry-checks:f")).toEqual(Option.none());
      expect(yield* store.labelHead(2, "mergeloop")).toEqual(Option.some("c"));
      yield* q.clearLabelHead(1, "retry-checks:f");
      expect(yield* store.labelHead(1, "retry-checks:f")).toEqual(Option.none());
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
