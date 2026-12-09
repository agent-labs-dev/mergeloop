// Each test kills a mutation that survived the rest of the suite: what it removes is named.
import { describe, expect, it } from "@effect/vitest";
import { Loop, Pending, Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, REPO, Run, seed } from "./support/Run.ts";

const MIN = 60_000;
const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));

const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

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
        yield* seed((yield* QueueStore).arm(Loop.TICK, yield* now));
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
        yield* seed(q.enqueue({ pr: 1, op: { op: "comment", pr: 1, body: "x" } }, t));
        yield* seed(q.arm("outbox", t));
        const tries = () => calls.filter(([, n]) => n === "stickyComment").length;
        yield* run.alarms(() => tries() >= 5, 50);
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
        // Ticks run every poll while the removal is retried.
        yield* run.alarms(
          Effect.map(now, (t) => t >= 15 * MIN),
          500,
        );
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
        for (let n = 1; n <= 11; n++)
          yield* seed(store.setLabelHead(n, `retry-checks:${FAILED}`, "old"));
        yield* run.tick();
        yield* run.tick();
        // #1's checks finish: the next pass reads it again.
        run.gh.state.checksOn.set("new-1", new Map([["ci", "Passed"]]));
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* run.kinds(1)).toContain("requeued");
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

  // Round three: the membership shape.

  /** #1 ejected for its checks, GitHub refusing its labels: parked at its head by 50 minutes. */
  const parked = () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
        s.failingAlways = ["removeLabel"];
      }),
    );
    const park = Effect.gen(function* () {
      yield* run.webhook();
      yield* run.alarms(
        Effect.map(now, (t) => t >= 50 * MIN),
        5_000,
      );
      expect((yield* (yield* QueueStore).parked).map((p) => p.pr)).toEqual([1]);
      run.gh.state.failingAlways = [];
      run.gh.state.checks.set("ci", "Passed");
    });
    return [run, park] as const;
  };

  it.effect("aParkIsLiftedByANewHead", () => {
    const [run, park] = parked();
    return against(
      run,
      Effect.gen(function* () {
        yield* park;
        run.gh.state.push(1, "pushed");
        yield* run.webhook();
        yield* run.alarms(() => run.merged().length > 0, 500);
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  it.effect("aLabeledEventOfAnotherLabelLiftsNoPark", () => {
    const [run, park] = parked();
    return against(
      run,
      Effect.gen(function* () {
        yield* park;
        yield* (yield* Queue).labeled(1, "something-else");
        expect((yield* (yield* QueueStore).parked).map((p) => p.pr)).toEqual([1]);
      }),
    );
  });

  it.effect("aWriteToAPrGoneIsDroppedAtOnce", () => {
    const run = Run.new(new Fake());
    const calls = timed(run, () => {});
    return against(
      run,
      Effect.gen(function* () {
        const t = yield* now;
        const q = yield* QueueStore;
        yield* seed(q.enqueue({ pr: 99, op: { op: "comment", pr: 99, body: "x" } }, t));
        yield* seed(q.arm("outbox", t));
        yield* (yield* Queue).runDue;
        expect(calls.filter(([, n]) => n === "stickyComment")).toHaveLength(1);
        expect(yield* run.kinds(99)).toEqual(["write-dropped"]);
      }),
    );
  });

  it.effect("theReaderTakesInNoPrWhoseReQueueIsUnwritten", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return against(
      run,
      Effect.gen(function* () {
        // Its trigger label written, the intent's commit not: as a step cut short left it.
        const store = yield* RepoStore;
        yield* seed(store.setLabelHead(1, `retry-checks:${FAILED}`, "queue:0:1:pr-1-v0"));
        const read = Option.getOrThrow(yield* Loop.readRepo(REPO, new Pending("t", 0), false));
        expect(read.units.map((u) => u.number)).toEqual([]);
        expect(read.requeue.map((pr) => pr.number)).toEqual([1]);
      }),
    );
  });

  it.effect("aHeadWhoseChecksFailedIsNotReadAgain", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).labels = [FAILED];
        s.push(1, "new-1");
        s.checksOn.set("new-1", new Map([["ci", "Failed"]]));
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* seed(store.setLabelHead(1, `retry-checks:${FAILED}`, "old"));
        yield* run.tick();
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.gh.state.checksReads).toBe(1);
      }),
    );
  });

  it.effect("aPersonsReQueueSaysNothingOfChecks", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).labels = [TRIGGER, FAILED];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.kinds(1)).toContain("requeued");
        expect(run.commentsOn(1).some((c) => c.startsWith("CI on the new head"))).toBe(false);
      }),
    );
  });

  it.effect("aReQueueDecidedForAHeadThatMovedWaitsForTheNewHeadsChecks", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).labels = [FAILED];
        s.push(1, "new-1");
      }),
    );
    let pushed = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        // The re-queue's first write fails; the author pushes a head CI has yet to finish.
        if (name === "addLabel" && !pushed) {
          pushed = true;
          run.gh.state.failNext.push("addLabel");
          run.gh.state.push(1, "new-2");
          run.gh.state.checksOn.set("new-2", new Map([["ci", "Pending"]]));
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* seed(store.setLabelHead(1, `retry-checks:${FAILED}`, "old"));
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(now, (t) => t >= 10 * MIN),
          500,
        );
        expect(pushed).toBe(true);
        expect(yield* run.kinds(1)).not.toContain("requeued");
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });

  it.effect("aLimitOnTheFirstTrunkHoldsTheTrunksAfterIt", () => {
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
      if (name === "branchRules" && limitedAt < 0) {
        limitedAt = at;
        run.gh.state.rateLimitNext = Option.some(["branchRules", at + 10 * MIN]);
      }
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => run.merged().length === 2, 500);
        const refused = calls.findIndex(([, n]) => n === "branchRules");
        const during = calls.slice(refused + 1).filter(([t]) => t < limitedAt + 10 * MIN);
        expect(during).toEqual([]);
      }),
    );
  });

  it.effect("aLimitMetReadingTheRepoHoldsEveryCall", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    let limitedAt = -1;
    const calls = timed(run, (at, name) => {
      if (name === "snapshot" && limitedAt < 0) {
        limitedAt = at;
        run.gh.state.rateLimitNext = Option.some(["snapshot", at + 10 * MIN]);
      }
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => run.merged().length > 0, 500);
        const refused = calls.findIndex(([, n]) => n === "snapshot");
        const during = calls.slice(refused + 1).filter(([t]) => t < limitedAt + 10 * MIN);
        expect(during).toEqual([]);
      }),
    );
  });

  it.effect("aRemovalOfALabelAlreadyOffIsWrittenAtOnce", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    // The label comes off while the rebase runs: the job is cancelled.
    run.rebase.custom = (job, gh) => {
      const result = run.rebase.rebase(job, "resolve");
      gh.state.pr(1).labels = [];
      return { result };
    };
    let removedAt = -1;
    timed(run, (at, name) => {
      if (name === "removeLabel") removedAt = at;
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.quiet();
        const events = yield* (yield* RepoStore).events(Option.some(1), 100);
        const cancelled = events.find((e) => e.kind === "cancelled");
        expect(removedAt).toBeGreaterThanOrEqual(0);
        expect(cancelled && Date.parse(cancelled.at)).toBe(removedAt);
      }),
    );
  });

  it.effect("aRetryMarkGoesOnceItsPrHasNeitherLabel", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).labels = [];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* seed(store.setLabelHead(1, `retry-checks:${FAILED}`, "old"));
        yield* run.tick();
        expect(yield* store.labelHead(1, `retry-checks:${FAILED}`)).toEqual(Option.none());
      }),
    );
  });
});
