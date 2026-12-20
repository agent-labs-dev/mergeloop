// The queue's step state: what a replayed step must find as the last commit left it.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Statement from "effect/sql/Statement";
import {
  type FlakeKind,
  FORK_FAILURES,
  PREP_JOBS,
  type PrepMarkKind,
  QueueStore,
} from "../src/QueueStore.ts";
import { RepoStore } from "../src/RepoStore.ts";
import { exec, Stores, T0 } from "./support.ts";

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
      // Pruned once long finished; one still running stays, and one beside the lanes, finished,
      // whose result is still to be taken.
      yield* q.addJob({ ...job, id: "j2" });
      yield* q.addJob({ ...job, id: "beside", trunk: PREP_JOBS });
      yield* q.finishJob("beside", { event: "Fixed" }, T0 + 1);
      expect(yield* q.pruneJobs(T0 + 3)).toBe(0);
      expect(yield* q.pruneJobs(T0 + 4)).toBe(1);
      expect(Option.isSome(yield* q.job("j2"))).toBe(true);
      expect(Option.isSome(yield* q.job("beside"))).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("theJobsUnderAKeyAreReadOldestFirstAndOneIsForgottenAlone", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const job = (id: string, trunk: string, startedAt: number) => ({
        id,
        trunk,
        pr: 7,
        spec: { task: "fix" },
        startedAt,
        deadline: startedAt + 10,
      });
      yield* q.addJob(job("b", "prep:main", T0 + 1));
      yield* q.addJob(job("a", "prep:main", T0 + 1));
      yield* q.addJob(job("c", "prep:main", T0));
      yield* q.addJob(job("lane", "main", T0));
      yield* q.finishJob("a", { event: "Fixed" }, T0 + 2);
      const under = yield* q.jobsUnder("prep:main");
      expect(under.map((j) => [j.id, Option.isSome(j.result)])).toEqual([
        ["c", false],
        ["a", true],
        ["b", false],
      ]);
      expect(yield* q.jobsUnder("prep:other")).toEqual([]);
      expect([yield* q.deleteJob("a"), yield* q.deleteJob("a")]).toEqual([true, false]);
      expect((yield* q.jobsUnder("prep:main")).map((j) => j.id)).toEqual(["c", "b"]);
      // One not finished goes as well.
      expect(yield* q.deleteJob("c")).toBe(true);
      expect((yield* q.jobsUnder("prep:main")).map((j) => j.id)).toEqual(["b"]);
      expect(Option.isSome(yield* q.job("lane"))).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("records what a job's sandbox is asked, while the job is open", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      yield* q.addJob({ id: "j", trunk: "main", pr: 1, spec: {}, startedAt: T0, deadline: T0 + 9 });
      // None until a start is about to be sent.
      expect(Option.getOrThrow(yield* q.job("j")).asked).toEqual(Option.none());
      expect(yield* q.markAsked("j", "q/1/1/0")).toBe(true);
      expect(Option.getOrThrow(yield* q.job("j")).asked).toEqual(Option.some("q/1/1/0"));
      // Nothing sent after all: none again.
      expect(yield* q.markAsked("j", undefined)).toBe(true);
      expect(Option.getOrThrow(yield* q.job("j")).asked).toEqual(Option.none());
      // A finished job's row is no longer written; an unknown job's never was.
      yield* q.markAsked("j", "q/1/1/0");
      yield* q.finishJob("j", { event: "Rebased" }, T0 + 1);
      expect(yield* q.markAsked("j", "q/1/1/0~merge")).toBe(false);
      expect(Option.getOrThrow(yield* q.job("j")).asked).toEqual(Option.some("q/1/1/0"));
      expect(yield* q.markAsked("nope", "q/1/1/0")).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("writes a stack's record only over the version it was read at", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const at = (version: number, settled = false) => ({
        version,
        settled,
        record: { version, phase: settled ? "done" : "running" },
      });
      expect(yield* q.stackRecord("j")).toEqual(Option.none());
      expect(yield* q.unsettledStacks).toEqual([]);
      expect(yield* q.writeStackRecord("j", 0, at(1))).toBe(true);
      // Replayed, the first write finds one there and writes nothing.
      expect(yield* q.writeStackRecord("j", 0, at(1))).toBe(false);
      expect(yield* q.writeStackRecord("j", 1, at(2))).toBe(true);
      // A write over a version another moved on writes nothing.
      expect(yield* q.writeStackRecord("j", 1, at(2, true))).toBe(false);
      expect(yield* q.stackRecord("j")).toEqual(Option.some({ version: 2, phase: "running" }));
      expect(yield* q.unsettledStacks).toEqual(["j"]);
      yield* q.writeStackRecord("k", 0, at(1));
      expect(yield* q.unsettledStacks).toEqual(["j", "k"]);
      expect(yield* q.writeStackRecord("j", 2, at(3, true))).toBe(true);
      expect(yield* q.unsettledStacks).toEqual(["k"]);
      expect(yield* q.stackRecord("j")).toEqual(Option.some({ version: 3, phase: "done" }));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("reads the stack runs not settled through their partial index, as its query runs", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      // The statement as the store ran it, its parameters too.
      const ran: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* q.unsettledStacks.pipe(
        Effect.provideService(Statement.CurrentTransformer, (self) =>
          Effect.sync(() => {
            ran.push(self.compile());
            return self;
          }),
        ),
      );
      expect(ran).toHaveLength(1);
      const [text, params] = ran[0] ?? ["", []];
      const plan = (yield* exec(
        `EXPLAIN QUERY PLAN ${text}`,
        ...(params as ReadonlyArray<number>),
      )) as ReadonlyArray<{ detail: string }>;
      const detail = plan.map((p) => p.detail).join("\n");
      expect(detail).toContain("USING COVERING INDEX stack_records_unsettled");
      expect(detail).not.toContain("TEMP B-TREE");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("forgets a settled stack's run with its job's row, and keeps one not settled", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const job = (id: string, trunk = "main") =>
        q.addJob({ id, trunk, pr: 10, spec: {}, startedAt: T0, deadline: T0 + 100 });
      const record = (id: string, settled: boolean) =>
        q.writeStackRecord(id, 0, { version: 1, settled, record: { id } });
      // Settled, its job finished before the bound: both go.
      yield* job("old");
      yield* q.finishJob("old", { kind: "error" }, T0 + 1);
      yield* record("old", true);
      // Settled, its job finished since: both stay, for a late notice to find.
      yield* job("late");
      yield* q.finishJob("late", { kind: "error" }, T0 + 50);
      yield* record("late", true);
      // Settled, its job still open: it stays.
      yield* job("open");
      yield* record("open", true);
      // Settled, its job's row forgotten before, as a job beside the lanes is: it goes.
      yield* record("dropped", true);
      // Not settled, its job pruned: it stays, owed, for the sweep.
      yield* job("owing");
      yield* q.finishJob("owing", { kind: "error" }, T0 + 1);
      yield* record("owing", false);
      // A job beside the lanes is never pruned: its run stays with it.
      yield* job("beside", PREP_JOBS);
      yield* q.finishJob("beside", { kind: "error" }, T0 + 1);
      yield* record("beside", true);
      expect(yield* q.pruneJobs(T0 + 10)).toBe(2);
      const kept = (yield* exec("SELECT id FROM stack_records ORDER BY id")) as ReadonlyArray<{
        id: string;
      }>;
      expect(kept.map((r) => r.id)).toEqual(["beside", "late", "open", "owing"]);
      expect(yield* q.stackRecord("old")).toEqual(Option.none());
      expect(yield* q.unsettledStacks).toEqual(["owing"]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuses a stack's record write that would not move it on, writing nothing", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const at = (version: number, tag: string) => ({
        version,
        settled: false,
        record: { version, tag },
      });
      yield* q.writeStackRecord("j", 0, at(1, "one"));
      yield* q.writeStackRecord("j", 1, at(2, "two"));
      // To its own version, or back: refused, as every door refuses what is no version at all.
      for (const [version, next] of [
        [2, 2],
        [2, 1],
        [0, 0],
        [-1, 1],
        [1.5, 3],
        [2, 2.5],
      ] as const) {
        const refused = yield* Effect.flip(q.writeStackRecord("j", version, at(next, "bad")));
        expect(refused._tag, `${version} -> ${next}`).toBe("StoreError");
      }
      expect(yield* q.stackRecord("j")).toEqual(Option.some({ version: 2, tag: "two" }));
      // Moved on, it is written.
      expect(yield* q.writeStackRecord("j", 2, at(3, "three"))).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("keeps a stack's record whatever became of its job's row", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const rec = (version: number) => ({ version, settled: false, record: { version } });
      // Its job finished, or never a row here: the record is the run's, read and written still.
      yield* q.addJob({ id: "f", trunk: "main", pr: 1, spec: {}, startedAt: T0, deadline: T0 + 9 });
      yield* q.finishJob("f", { event: "Rebased" }, T0 + 1);
      expect(yield* q.writeStackRecord("f", 0, rec(1))).toBe(true);
      expect(yield* q.writeStackRecord("gone", 0, rec(1))).toBe(true);
      expect(yield* q.writeStackRecord("gone", 1, rec(2))).toBe(true);
      expect(yield* q.stackRecord("gone")).toEqual(Option.some({ version: 2 }));
      expect(yield* q.unsettledStacks).toEqual(["f", "gone"]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("reads a PR's jobs under any key, the oldest first, and no other PR's", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const add = (id: string, trunk: string, pr: number, startedAt: number) =>
        q.addJob({ id, trunk, pr, spec: {}, startedAt, deadline: startedAt + 10 });
      yield* add("seven-lane", "main", 7, T0 + 1);
      yield* add("seven-prep", "prep:main", 7, T0);
      yield* add("eight", "main", 8, T0);
      yield* q.finishJob("seven-lane", { event: "Rebased" }, T0 + 2);
      expect((yield* q.jobsOfPr(7)).map((j) => [j.id, j.trunk, Option.isSome(j.result)])).toEqual([
        ["seven-prep", "prep:main", false],
        ["seven-lane", "main", true],
      ]);
      expect((yield* q.jobsOfPr(8)).map((j) => j.id)).toEqual(["eight"]);
      expect(yield* q.jobsOfPr(9)).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("theJobsUnderAKeyAreReadByTheirIndexWithNoSort", () =>
    Effect.gen(function* () {
      const plan = (yield* exec(
        "EXPLAIN QUERY PLAN SELECT id, trunk, pr, spec, started_at, deadline, started, result, finished_at FROM jobs WHERE trunk = ? ORDER BY started_at, id",
        ":prep",
      )) as ReadonlyArray<{ detail: string }>;
      const detail = plan.map((r) => r.detail).join("\n");
      expect(detail).toContain("jobs_by_trunk");
      expect(detail).not.toContain("TEMP B-TREE");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aPrepMarkIsOnePerPrAndKind", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const mark = (pr: number, kind: PrepMarkKind, head: string, at: number, why?: string) => ({
        pr,
        kind,
        head,
        at,
        why: Option.fromNullishOr(why),
      });
      yield* q.setPrepMark(mark(7, "conflict", "h1", T0));
      yield* q.setPrepMark(mark(7, "unavailable", "h1", T0, "no key"));
      yield* q.setPrepMark(mark(3, "left", "h0", T0 + 5));
      // A new head takes the old one's place.
      yield* q.setPrepMark(mark(7, "conflict", "h2", T0 + 1));
      expect(yield* q.prepMarks).toEqual([
        mark(3, "left", "h0", T0 + 5),
        mark(7, "conflict", "h2", T0 + 1),
        mark(7, "unavailable", "h1", T0, "no key"),
      ]);
      expect([
        yield* q.deletePrepMark(7, "conflict"),
        yield* q.deletePrepMark(7, "conflict"),
      ]).toEqual([true, false]);
      expect(yield* q.prepMarks).toEqual([
        mark(3, "left", "h0", T0 + 5),
        mark(7, "unavailable", "h1", T0, "no key"),
      ]);
      // Why goes with the mark it replaces: a new reason, or none.
      yield* q.setPrepMark(mark(7, "unavailable", "h2", T0 + 2, "rate limited"));
      expect((yield* q.prepMarks).at(-1)).toEqual(
        mark(7, "unavailable", "h2", T0 + 2, "rate limited"),
      );
      yield* q.setPrepMark(mark(7, "unavailable", "h3", T0 + 3));
      expect((yield* q.prepMarks).at(-1)).toEqual(mark(7, "unavailable", "h3", T0 + 3));
      // A PR or a time that is no natural number is refused, and nothing is written.
      for (const bad of [mark(-1, "left", "h", T0), mark(4, "left", "h", -1)]) {
        const e = yield* Effect.flip(q.setPrepMark(bad));
        expect(e._tag).toBe("StoreError");
      }
      expect((yield* q.prepMarks).map((m) => m.pr)).toEqual([3, 7]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aFlakeIsOnePerPrHeadAndKindAndAPrLeavingKeepsOnlyItsRefusals", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const flake = (pr: number, head: string, kind: FlakeKind, at: number, body = "") => ({
        pr,
        head,
        kind,
        at,
        body,
      });
      yield* q.setFlake(flake(7, "h1", "reran", T0, "[1]"));
      yield* q.setFlake(flake(7, "h1", "refused", T0));
      yield* q.setFlake(flake(7, "h0", "passed", T0, "note"));
      yield* q.setFlake(flake(3, "h1", "reran", T0, "[3]"));
      // The same PR, head and kind: the later in its place.
      yield* q.setFlake(flake(7, "h1", "reran", T0 + 1, "[1,2]"));
      expect(yield* q.flakesOf(7)).toEqual([
        flake(7, "h0", "passed", T0, "note"),
        flake(7, "h1", "refused", T0),
        flake(7, "h1", "reran", T0 + 1, "[1,2]"),
      ]);
      yield* q.forgetFlakes(7);
      yield* q.deleteFlake(3, "h1", "reran");
      expect(yield* q.flakes).toEqual([flake(7, "h1", "refused", T0)]);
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

  it.effect("aLabelWriteKeepsWhereItsHistoryStoodAndTheEventThatSettledIt", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      yield* q.enqueue({ pr: 1, op: "a", label: { decided: T0, after: 7 } }, T0);
      yield* q.enqueue({ pr: 1, op: "b", label: { decided: T0, after: 0 } }, T0);
      yield* q.enqueue({ pr: 1, op: "c", label: { decided: T0, after: 9 } }, T0);
      expect((yield* q.labelEffects).map((e) => e.after)).toEqual([7, 0, 9]);
      const [a, b, c] = yield* q.labelEffects;
      expect(Option.map(yield* q.labelEffect(b?.seq ?? 0), (e) => e.op)).toEqual(Option.some("b"));
      yield* q.enqueue({ pr: 2, op: "comment" }, T0);
      expect(yield* q.labelEffect((c?.seq ?? 0) + 1)).toEqual(Option.none());
      yield* q.settle([a?.seq ?? 0, b?.seq ?? 0], T0 + 1, new Map([[a?.seq ?? 0, "LE_9"]]));
      // A claim stays the first one.
      yield* q.settle([a?.seq ?? 0], T0 + 2, new Map([[a?.seq ?? 0, "LE_10"]]));
      expect((yield* q.labelEffects).map((e) => [e.settled, e.claimed])).toEqual([
        [Option.some(T0 + 1), Option.some("LE_9")],
        [Option.some(T0 + 1), Option.none()],
        [Option.none(), Option.none()],
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aPrsCountOfLabelEventsMovesOnlyForward", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      yield* q.sawLabels(
        [
          [1, 5],
          [2, 3],
        ],
        T0,
      );
      // A read that lags moves no count back; its time is the PR's last read.
      yield* q.sawLabels(
        [
          [1, 4],
          [3, 0],
        ],
        T0 + 1,
      );
      expect(yield* q.labelReads([1, 2, 3, 4])).toEqual(
        new Map([
          [1, 5],
          [2, 3],
          [3, 0],
        ]),
      );
      // Only the PRs asked for.
      expect(yield* q.labelReads([2])).toEqual(new Map([[2, 3]]));
      yield* q.pruneLabelReads(T0 + 1);
      expect(yield* q.labelReads([1, 2, 3])).toEqual(
        new Map([
          [1, 5],
          [3, 0],
        ]),
      );
    }).pipe(Effect.provide(Stores)),
  );

  // Every list a store function takes is one bound JSON text, under a Durable Object's 100
  // parameters at any length.
  for (const n of [0, 1, 99, 100, 101, 1000]) {
    it.effect(`takesListsOf${n}WithinADurableObjectsLimits`, () =>
      Effect.gen(function* () {
        const q = yield* QueueStore;
        const prs = Array.from({ length: n }, (_, i) => i + 1);
        for (const pr of prs) {
          yield* q.enqueue({ pr, op: { op: "label", pr }, label: { decided: T0, after: 0 } }, T0);
        }
        const seqs = (yield* q.labelEffects).map((e) => e.seq);
        yield* q.settle(seqs, T0 + 1, new Map(seqs.map((s) => [s, `LE_${s}`] as const)));
        const effects = yield* q.labelEffects;
        expect(effects.filter((e) => Option.isSome(e.settled))).toHaveLength(n);
        expect(effects.filter((e) => Option.isSome(e.claimed))).toHaveLength(n);
        yield* q.sawLabels(
          prs.map((pr) => [pr, pr] as const),
          T0,
        );
        expect((yield* q.labelReads(prs)).size).toBe(n);
        yield* q.keepForkWaits(prs);
      }).pipe(Effect.provide(Stores)),
    );
  }

  it.effect("aBillingCountHoldsBackNoGitHubWriteOfItsPrNorOneACount", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      yield* q.enqueue({ pr: 1, op: { op: "billing" } }, T0);
      yield* q.enqueue({ pr: 1, op: { op: "comment" } }, T0);
      yield* q.enqueue({ pr: 1, op: { op: "billing", n: 2 } }, T0);
      const [count] = yield* q.outbox(10);
      yield* q.retry(count?.seq ?? 0, T0 + 1_000_000);
      // The comment goes behind no count; the second count waits behind the first.
      expect((yield* q.due(T0, 10)).map((o) => o.op)).toEqual([{ op: "comment" }]);
      yield* q.done((yield* q.due(T0, 10))[0]?.seq ?? 0);
      expect(yield* q.due(T0, 10)).toEqual([]);
      expect(yield* q.nextWrite).toEqual(Option.some(T0 + 1_000_000));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aLabelWriteStaysAsAnEffectUntilAReadSettlesItOrItsTimeIsPast", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      yield* q.enqueue({ pr: 1, op: "add", label: { decided: T0, after: 0 } }, T0);
      yield* q.enqueue({ pr: 1, op: "comment" }, T0);
      yield* q.enqueue({ pr: 2, op: "remove", label: { decided: T0, after: 0 } }, T0);
      yield* q.enqueue({ pr: 3, op: "add", label: { decided: T0 + 1, after: 0 } }, T0 + 1);
      const [add, comment, remove, other] = yield* q.outbox(10);
      expect(add?.decided).toEqual(Option.some(T0));
      expect(comment?.decided).toEqual(Option.none());
      // Delivered or refused for good, a label write is no longer to make, and its PR's next
      // write is due behind it; a comment is no label effect.
      yield* q.delivered(add?.seq ?? 0, T0 + 5);
      yield* q.refused(remove?.seq ?? 0);
      expect((yield* q.outbox(10)).map((o) => o.op)).toEqual(["comment", "add"]);
      expect((yield* q.due(T0 + 5, 10)).map((o) => o.op)).toEqual(["comment", "add"]);
      expect(yield* q.nextWrite).toEqual(Option.some(T0));
      expect(
        (yield* q.labelEffects).map((e) => [
          e.pr,
          e.op,
          e.decided,
          e.delivered,
          e.refused,
          e.settled,
        ]),
      ).toEqual([
        [1, "add", T0, Option.some(T0 + 5), false, Option.none()],
        [2, "remove", T0, Option.none(), true, Option.none()],
        [3, "add", T0 + 1, Option.none(), false, Option.none()],
      ]);
      // A read settles a write once, at its first time; one settled before not yet made is gone
      // from the writes to make.
      yield* q.settle([], T0 + 6);
      yield* q.settle([add?.seq ?? 0, other?.seq ?? 0], T0 + 10);
      yield* q.settle([add?.seq ?? 0], T0 + 20);
      expect((yield* q.labelEffects).map((e) => [e.pr, e.settled])).toEqual([
        [1, Option.some(T0 + 10)],
        [2, Option.none()],
        [3, Option.some(T0 + 10)],
      ]);
      expect((yield* q.outbox(10)).map((o) => o.op)).toEqual(["comment"]);
      // Settled or made ones go after their time; a refused one stays until settled.
      yield* q.enqueue({ pr: 4, op: "add", label: { decided: T0 + 1, after: 0 } }, T0 + 1);
      const [made] = (yield* q.outbox(10)).filter((o) => o.pr === 4);
      yield* q.delivered(made?.seq ?? 0, T0 + 12);
      yield* q.pruneLabelWrites(T0 + 10);
      expect((yield* q.labelEffects).map((e) => e.pr)).toEqual([2, 3, 4]);
      yield* q.pruneLabelWrites(T0 + 11);
      expect((yield* q.labelEffects).map((e) => e.pr)).toEqual([2, 4]);
      yield* q.pruneLabelWrites(T0 + 13);
      expect((yield* q.labelEffects).map((e) => e.pr)).toEqual([2]);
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
