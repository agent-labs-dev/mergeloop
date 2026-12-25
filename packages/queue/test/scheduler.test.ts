// The scheduler's own rules, which no Rust test has: the throttles, the alarm's budget, what a
// job's result may do, the bound on a pending merge, and pruning.
import { describe, expect, it } from "@effect/vitest";
import { Loop, Queue, RESULTS } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { FAILED, Fake } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

const MIN = 60_000;
const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));
const ticks = Effect.map(
  Effect.flatMap(RepoStore, (s) => s.meta(Loop.META.ticks)),
  (v) => Number(Option.getOrElse(v, () => "0")),
);

describe("scheduler", () => {
  it.effect("webhooksRunTheTickNoMoreThanOnceATickGap", () => {
    const run = Run.new(new Fake());
    return Effect.provide(
      Effect.gen(function* () {
        const queue = yield* Queue;
        yield* run.tick();
        expect(yield* ticks).toBe(1);
        // A burst of webhooks, as a CI run's checks send.
        for (const at of [1_000, 2_000, 3_000]) {
          yield* TestClock.setTime(at);
          yield* queue.wake;
          yield* queue.runDue;
        }
        expect(yield* ticks).toBe(1);
        yield* TestClock.setTime(10_000);
        yield* queue.runDue;
        expect(yield* ticks).toBe(2);
      }),
      run.layer,
    );
  });

  it.effect("aWebhookCutsTheWaitAfterChecksRestartedShort", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addPr(1);
        s.required = ["ci"];
        s.restartOnMerge = Option.some(["ci", 3]);
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const queue = yield* Queue;
        let mergedAt = 0;
        let nextChecks = 0;
        run.onCall = (_, name) =>
          Effect.gen(function* () {
            if (name === "merge" && mergedAt === 0) {
              mergedAt = yield* now;
              // The checks' webhook comes as the merge is refused.
              yield* queue.wake;
            } else if (name === "checks" && mergedAt > 0 && nextChecks === 0) {
              nextChecks = yield* now;
            }
          });
        yield* run.tick();
        expect(yield* run.kinds(1)).toContain("checks-restarted");
        expect(run.merged()).toEqual([1]);
        expect(nextChecks - mergedAt).toBeLessThan(Duration.toMillis(Loop.CHECKS_POLL));
      }),
      run.layer,
    );
  });

  it.effect("anAlarmDoesNoMoreThanItsBudgetAndLeavesTheRestDue", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
      }),
    );
    run.config = { stepBudget: 2 };
    return Effect.provide(
      Effect.gen(function* () {
        const queue = yield* Queue;
        const q = yield* QueueStore;
        yield* seed(q.armBy(Loop.TICK, yield* now));
        const reports = yield* queue.runDue;
        expect(reports.length).toBe(2);
        // The lane's job goes on at the next alarm, at once.
        expect(yield* queue.nextAlarm).toEqual(Option.some(yield* now));
        yield* run.drain();
        expect(run.merged()).toEqual([1, 2]);
      }),
      run.layer,
    );
  });

  it.effect("aResultOfAJobUnknownOrFinishedWakesNothing", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        const queue = yield* Queue;
        const q = yield* QueueStore;
        yield* run.tick();
        const result = { kind: "error", reason: "late", agentUnavailable: null } as const;
        yield* queue.jobFinished("never-started", result);
        const [id] = run.rebase.started;
        if (id === undefined) throw new Error("no job started");
        yield* queue.jobFinished(id, result);
        expect((yield* q.wakeups).map((w) => w.key)).not.toContain(RESULTS);
        expect(run.merged()).toEqual([1]);
      }),
      run.layer,
    );
  });

  it.effect("aMergeGitHubKeepsPendingFailsTheJobAfterThirtyMinutes", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.mergePending = 1_000_000;
      }),
    );
    // Every merge GitHub is asked for stays pending.
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "merge") run.gh.state.mergePending = 1_000_000;
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.settle();
        // Pending past the bound twice: the second failure is past `JOB_ERRORS_FOR`, and ejects.
        expect(run.merged()).toEqual([]);
        expect(run.labels(1)).toEqual([FAILED]);
        const why = yield* run.messages(1, "ejected");
        expect(why[0]).toContain("was still pending after 30 minutes");
        // Each merge asked once, each on its own head.
        expect(run.gh.writes("merge").map(([, sha]) => sha)).toEqual(["pr-1-r1", "pr-1-r2"]);
      }),
      run.layer,
    );
  });

  it.effect("aTickPrunesFinishedJobsAfterADay", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* QueueStore;
        yield* run.tick();
        const [id] = run.rebase.started;
        if (id === undefined) throw new Error("no job started");
        expect(Option.isSome(yield* q.job(id))).toBe(true);
        yield* TestClock.adjust("25 hours");
        yield* run.tick();
        expect(yield* q.job(id)).toEqual(Option.none());
        expect(yield* now).toBeGreaterThan(24 * 60 * MIN);
      }),
      run.layer,
    );
  });

  // `tick()`'s boundary: what is due when it is called runs before the tick reads the repo; what
  // comes due after, after it.
  const cutThenTick = (later: number) => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        run.gh.state.mergeHangs = Option.some("merged");
        expect(yield* run.tick()).toBe("cut");
        const q = yield* QueueStore;
        const lane = (yield* q.wakeups).find((w) => w.key === Loop.laneKey("main"));
        expect(lane !== undefined && lane.at <= (yield* now)).toBe(true);
        if (later > 0) yield* seed(q.arm(Loop.laneKey("main"), (yield* now) + later));
        const calls: Array<string> = [];
        run.onCall = (_, name) => Effect.sync(() => void calls.push(name));
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        return calls;
      }),
      run.layer,
    );
  };

  it.effect("aStepDueWhenTheTickIsCalledRunsBeforeTheTickReads", () =>
    Effect.gen(function* () {
      const calls = yield* cutThenTick(0);
      // The lane's step saw the merge before the tick read the config file.
      expect(calls.indexOf("mergedAs")).toBeGreaterThan(-1);
      expect(calls.indexOf("mergedAs")).toBeLessThan(calls.indexOf("configFile"));
    }),
  );

  it.effect("aStepDueAfterTheTickIsCalledRunsAfterTheTickReads", () =>
    Effect.gen(function* () {
      const calls = yield* cutThenTick(5_000);
      expect(calls.indexOf("configFile")).toBeGreaterThan(-1);
      expect(calls.indexOf("configFile")).toBeLessThan(calls.indexOf("mergedAs"));
    }),
  );

  it.effect("anAlarmThatFailsBeforeAStepIsPickedStopsThere", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        // A write the store cannot read: delivery fails before any wakeup is picked.
        const sql = yield* SqlClient.SqlClient;
        yield* seed(sql`INSERT INTO outbox (pr, op, next_at, at) VALUES (1, 'not json', 0, 0)`);
        yield* seed((yield* QueueStore).armBy(Loop.TICK, yield* now));
        const reads = () => run.statements.filter((s) => s.includes("FROM outbox o")).length;
        const before = reads();
        const alarm = yield* Effect.result((yield* Queue).runDue);
        expect(Result.isFailure(alarm)).toBe(true);
        expect(reads() - before).toBe(1);
      }),
      run.layer,
    );
  });
});
