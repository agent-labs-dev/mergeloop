// Each test kills a mutation that survived the rest of the suite: what it removes is named.
import { describe, expect, it } from "@effect/vitest";
import { Loop, Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const MIN = 60_000;
const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));

const against = <A, E>(
  run: Run,
  body: Effect.Effect<A, E, Loop.LoopEnv | Queue | SqlClient.SqlClient>,
) => Effect.provide(body, run.layer);

/** `onCall` that records each call's time and name. */
const timed = (
  run: Run,
  also: (at: number, name: string, args: ReadonlyArray<unknown>) => void,
) => {
  const calls: Array<readonly [number, string]> = [];
  run.onCall = (_, name, args) =>
    Effect.map(now, (at) => {
      calls.push([at, name]);
      also(at, name, args);
    });
  return calls;
};

describe("mutants", () => {
  // The hold re-check in `mergeAsk`.
  it.effect("aHoldBetweenTheIntentAndTheAskStopsTheMerge", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    let drafted = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        // The intent's step reads the commits after its own hold check.
        if (name === "commitMessages" && !drafted) {
          drafted = true;
          run.gh.state.pr(1).isDraft = true;
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(drafted).toBe(true);
        expect(run.gh.writes("merge")).toEqual([]);
        expect(yield* run.kinds(1)).toContain("held");
      }),
    );
  });

  // The rate-limit check in `deliver`: a tick whose later trunk hits the limit delivers nothing
  // its earlier trunk queued.
  it.effect("aWriteQueuedWhenALimitHitsWaitsForItToLift", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addBranch("release");
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addPr(1);
        s.addPr(2);
        s.retarget(2, "release");
      }),
    );
    let limitedAt = -1;
    const calls = timed(run, (at, name) => {
      if (name === "branchSha" && limitedAt < 0) {
        limitedAt = at;
        run.gh.state.rateLimitNext = Option.some(["branchSha", at + 10 * MIN]);
      }
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.settle();
        const refused = calls.findIndex(([, name]) => name === "branchSha");
        const during = calls.slice(refused + 1).filter(([at]) => at < limitedAt + 10 * MIN);
        expect(during).toEqual([]);
        expect([...run.merged()].sort()).toEqual([1, 2]);
      }),
    );
  });

  // The deadline check of a job not started.
  it.effect("aJobThatCouldNotStartBeforeItsDeadlineNeverStarts", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    let limited = false;
    timed(run, (at, name, args) => {
      if (name === "stickyComment" && String(args[2]).startsWith("Rebasing") && !limited) {
        limited = true;
        run.gh.state.rateLimitNext = Option.some(["pullRequest", at + 50 * MIN]);
      }
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.settle();
        expect(limited).toBe(true);
        expect(run.merged()).toEqual([1]);
        // The first job's deadline passed before it could start: only the second started.
        expect(run.rebase.started).toHaveLength(1);
        expect((yield* run.kinds(1)).filter((k) => k === "rebasing")).toHaveLength(2);
      }),
    );
  });

  // The stored status comment id, which a lagging comment list cannot replace.
  it.effect("aLaggingCommentListMakesNoSecondStatusComment", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.commentListLags = true;
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        expect(run.gh.state.issueComments.filter((c) => c.pr === 1)).toHaveLength(1);
      }),
    );
  });

  // The alarm's call budget.
  it.effect("anAlarmPastItsCallBudgetStopsAfterTheStep", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    run.config = { callBudget: 1 };
    return against(
      run,
      Effect.gen(function* () {
        yield* (yield* QueueStore).arm(Loop.TICK, yield* now);
        const reports = yield* (yield* Queue).runDue;
        expect(reports.map((r) => r.key)).toEqual([Loop.TICK]);
      }),
    );
  });

  // The job row written in the step's commit: an eviction at a commit whose replay decides
  // otherwise leaves no row behind.
  it.effect("aReplayThatStartsNoJobLeavesNoJobRow", () =>
    Effect.gen(function* () {
      let evicted = 0;
      for (let at = 1; at <= 8; at++) {
        const run = Run.new(new Fake((s) => s.addPr(1)));
        run.commitFault = at;
        run.replayDelay = 1_000;
        // The label comes off while the object restarts: the replay cancels.
        let first = -1;
        timed(run, (t) => {
          if (first >= 0) return;
          first = t;
          run.at(t + 500, (s) => {
            s.pr(1).labels = [];
          });
        });
        const orphans = yield* against(
          run,
          Effect.gen(function* () {
            yield* run.settle();
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ id: string }>`SELECT id FROM jobs
              WHERE started = 0 AND finished_at IS NULL`;
          }),
        );
        expect(
          orphans.map((o) => o.id),
          `commit ${at}`,
        ).toEqual([]);
        if (run.evictions > 0) evicted += 1;
      }
      expect(evicted).toBeGreaterThan(0);
    }),
  );

  // The backoff: each retry waits twice the last.
  it.effect("aRetriedWriteBacksOffDoublingEachTime", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.failingAlways = ["stickyComment"];
      }),
    );
    const calls = timed(run, () => {});
    return against(
      run,
      Effect.gen(function* () {
        const q = yield* QueueStore;
        const t = yield* now;
        yield* q.enqueue(
          {
            trunk: Option.none(),
            pr: 1,
            critical: false,
            group: "g",
            op: { op: "comment", pr: 1, body: "x" },
          },
          t,
        );
        yield* q.arm("outbox", t);
        yield* run.alarms(() => false, 50);
        const at = calls.filter(([, n]) => n === "stickyComment").map(([a]) => a);
        expect(at.slice(1).map((a, i) => a - (at[i] ?? 0))).toEqual([
          15_000, 30_000, 60_000, 120_000,
        ]);
      }),
    );
  });

  // The critical-write wait: a tick while an ejected PR's label removal is retried does not read
  // it as queued.
  it.effect("anEjectedPrWhoseLabelRemovalIsRetriedIsNotQueuedAgain", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
        s.failNext = ["removeLabel", "removeLabel", "removeLabel"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* (yield* Queue).wake;
        // Ticks run every poll while the removal backs off.
        yield* run.alarms(() => false, 200);
        expect((yield* run.kinds(1)).filter((k) => k === "enqueued")).toEqual(["enqueued"]);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });

  // The bound on a `resume` run: a merge GitHub keeps pending is given up 30 minutes on.
  it.effect("aResumeRunWhoseMergeStaysPendingEndsAtItsBound", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.mergePending = 1_000_000;
      }),
    );
    let first = -1;
    timed(run, (at, name) => {
      // The first poll of the merge fails: the run becomes a `resume` run.
      if (name === "mergeStatus" && first < 0) {
        first = at;
        run.gh.state.failNext.push("mergeStatus");
      }
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* (yield* Queue).wake;
        yield* run.alarms(() => run.merged().length > 0, 5_000);
        expect(first).toBeGreaterThanOrEqual(0);
        // Past the bound the run went, and the job asked for the merge again.
        expect(run.merged()).toEqual([1]);
        expect(run.gh.writes("merge")).toHaveLength(2);
        expect(yield* now).toBeGreaterThanOrEqual(first + 30 * MIN);
      }),
    );
  });

  // Lanes saved only when they change.
  it.effect("aTickThatChangesNoLaneSavesNone", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.settle();
        const store = yield* RepoStore;
        const version = (yield* store.lanes).map((l) => [l.trunk, l.version]);
        yield* TestClock.adjust(5 * MIN);
        yield* run.tick();
        expect((yield* store.lanes).map((l) => [l.trunk, l.version])).toEqual(version);
      }),
    );
  });

  // The re-queue cursor goes back to the start after a full pass.
  it.effect("aPassThatEndsStartsTheNextFromTheFirst", () => {
    const run = Run.new(
      new Fake((s) => {
        for (let n = 1; n <= 11; n++) {
          s.addPr(n);
          s.pr(n).labels = [FAILED];
          s.push(n, `new-${n}`);
          s.checksOn.set(`new-${n}`, new Map([["ci", "Pending"]]));
        }
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        for (let n = 1; n <= 11; n++) yield* store.setLabelHead(n, `retry-checks:${FAILED}`, "old");
        yield* run.tick();
        yield* run.tick();
        // #1's checks finish: the next pass reads it again.
        run.gh.state.checksOn.set("new-1", new Map([["ci", "Passed"]]));
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.labels(1)).toContain(TRIGGER);
      }),
    );
  });

  // A limit shorter than a poll: the trunks it cut off go on when it lifts.
  it.effect("aShortLimitOnALaterTrunkHoldsItOnlyUntilItLifts", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addBranch("release");
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addStack(10, [3, 4], [4]);
        s.addPr(2);
        s.retarget(2, "release");
      }),
    );
    let limitedAt = -1;
    const calls = timed(run, (at, name) => {
      if (name === "branchSha" && limitedAt < 0) {
        limitedAt = at;
        run.gh.state.rateLimitNext = Option.some(["branchSha", at + 10_000]);
      }
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* (yield* Queue).wake;
        yield* run.alarms(() => calls.filter(([, n]) => n === "branchSha").length >= 2, 200);
        const second = calls.find(([at, name]) => at > limitedAt && name === "branchSha");
        expect(second?.[0]).toBe(limitedAt + 10_000);
      }),
    );
  });

  // A write of the label that goes through clears a give-up marker of it.
  it.effect("aLabelWriteThatGoesThroughClearsItsGiveUpMarker", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const q = yield* QueueStore;
        const t = yield* now;
        yield* store.setLabelHead(1, `stuck-label:${TRIGGER}`, "pr-1");
        yield* q.enqueue(
          {
            trunk: Option.none(),
            pr: 1,
            critical: true,
            group: "g",
            op: { op: "removeLabel", pr: 1, label: TRIGGER },
          },
          t,
        );
        yield* q.arm("outbox", t);
        yield* (yield* Queue).runDue;
        expect(yield* store.labelHead(1, `stuck-label:${TRIGGER}`)).toEqual(Option.none());
      }),
    );
  });
});
