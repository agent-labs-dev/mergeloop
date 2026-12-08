// What the second review found the step machine got wrong: each test failed before its fix.
import { describe, expect, it } from "@effect/vitest";
import { Loop, Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const MIN = 60_000;
const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));

/** `body` against `run`, on its own store. */
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Loop.LoopEnv | Queue>) =>
  Effect.provide(body, run.layer);

describe("hardening", () => {
  it.effect("aHeadMovedBeforeTheMergeIsRebasedAgainNotAskedForever", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    // The merge's intent is recorded, then the author pushes before GitHub is asked.
    let pushed = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "commitMessages" && !pushed) {
          pushed = true;
          run.gh.state.push(1, "author-push");
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.kinds(1)).toEqual([
          "enqueued",
          "rebasing",
          "published",
          "head-moved",
          "rebasing",
          "published",
          "merged",
        ]);
        expect(run.gh.writes("merge").map(([, sha]) => sha)).toEqual(["pr-1-r2"]);
      }),
    );
  });

  it.effect("aFullRequeuePassWithNothingReadyWaitsAPoll", () => {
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
        // Ten PRs read, then the eleventh, which ends the pass.
        yield* run.tick();
        yield* run.tick();
        const q = yield* QueueStore;
        const tick = (yield* q.wakeups).find((w) => w.key === Loop.TICK);
        expect(tick?.at).toBe((yield* now) + MIN);
        expect(run.gh.state.checksReads).toBe(11);
      }),
    );
  });

  it.effect("anEjectionWhoseLabelRemovalIsGivenUpAddsNoFailedLabelAndIsNotQueuedAgain", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
      }),
    );
    // Every removal of the trigger label fails, for good.
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "removeLabel" && args[2] === TRIGGER)
          run.gh.state.failNext.push("removeLabel");
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.settle();
        expect(run.gh.writes("addLabel")).toEqual([]);
        expect(run.labels(1)).toEqual([TRIGGER]);
        expect((yield* run.kinds(1)).filter((k) => k === "enqueued")).toEqual(["enqueued"]);
        expect(yield* run.kinds(1)).toContain("write-failed");
        // The comment that says it was ejected is not sent while it is not.
        expect(run.commentsOn(1).some((c) => c.startsWith("Ejected"))).toBe(false);
        // A push makes a new head, which the queue takes again.
        run.gh.state.push(1, "pr-1-v1");
        run.gh.state.checks.set("ci", "Passed");
        run.onCall = undefined;
        yield* run.settle();
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  it.effect("theEjectedCommentWaitsForTheLabelsThatMakeItTrue", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
        s.failNext = ["removeLabel", "removeLabel"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.settle();
        const log = run.gh.log.map(([name, , arg]) => `${name}:${String(arg)}`);
        const removed = log.lastIndexOf(`removeLabel:${TRIGGER}`);
        const said = log.findIndex((l) => l.startsWith("stickyComment:Ejected"));
        expect(removed).toBeGreaterThan(-1);
        expect(said).toBeGreaterThan(removed);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });

  it.effect("aGivenUpWriteIsKeptThroughAnEviction", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
        s.failingAlways = ["removeLabel"];
      }),
    );
    // The eviction comes right after the last try is refused.
    let tries = 0;
    run.onCall = (n, name) =>
      Effect.sync(() => {
        if (name === "removeLabel" && ++tries === 8) run.fault = { at: n, when: "after" };
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.settle();
        expect(run.evictions).toBe(1);
        expect((yield* run.kinds(1)).filter((k) => k === "write-failed").length).toBe(1);
        expect((yield* run.kinds(1)).filter((k) => k === "enqueued").length).toBe(1);
      }),
    );
  });

  it.effect("aRateLimitOnALaterTrunkIsRecordedAndHoldsEveryCall", () => {
    // `main` fails first, for a stack this slice has not ported; then `release` hits the limit.
    const run = Run.new(
      new Fake((s) => {
        s.addBranch("release");
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addStack(10, [3, 4], [4]);
        s.addPr(2);
        s.retarget(2, "release");
      }),
    );
    const callsAt: Array<readonly [number, string]> = [];
    let limitedAt = -1;
    run.onCall = (_, name) =>
      Effect.gen(function* () {
        const at = yield* now;
        callsAt.push([at, name]);
        // The release lane's head is the first call of the second trunk.
        if (name === "branchSha" && limitedAt < 0) {
          limitedAt = at;
          run.gh.state.rateLimitNext = Option.some(["branchSha", at + 10 * MIN]);
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        // `main` fails every tick, for its stack: three ticks, each failing.
        for (let i = 0; i < 3; i++) yield* run.tryTick();
        expect(limitedAt).toBeGreaterThanOrEqual(0);
        const refused = callsAt.findIndex(([, name]) => name === "branchSha");
        const during = callsAt.slice(refused + 1).filter(([at]) => at < limitedAt + 10 * MIN);
        expect(during).toEqual([]);
        expect(run.merged()).toEqual([2]);
        // The trunk the limit cut off goes on once it lifts, not a poll after.
        const second = callsAt.find(
          ([at, name]) => at >= limitedAt + 10 * MIN && name === "branchSha",
        );
        expect(second?.[0]).toBe(limitedAt + 10 * MIN);
      }),
    );
  });

  it.effect("aRateLimitInABestEffortReadIsNeverSwallowed", () => {
    // The merge's step reads the PR's commits for its closing issues, best-effort: a rate limit
    // there must stop the step, not let the merge out.
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const callsAt: Array<readonly [number, string]> = [];
    let limitedAt = 0;
    run.onCall = (_, name) =>
      Effect.gen(function* () {
        const at = yield* now;
        callsAt.push([at, name]);
        if (name === "commitMessages" && limitedAt === 0) {
          limitedAt = at;
          run.gh.state.rateLimitNext = Option.some(["commitMessages", at + 10 * MIN]);
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.settle();
        expect(limitedAt).toBeGreaterThan(0);
        // Every call after the one refused, until the limit lifts: none.
        const refused = callsAt.findIndex(([, name]) => name === "commitMessages");
        const during = callsAt.slice(refused + 1).filter(([at]) => at < limitedAt + 10 * MIN);
        expect(during).toEqual([]);
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  it.effect("aRetryingWriteOfOneLaneHoldsNoOtherLane", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addBranch("release");
        s.config = Option.some("version: 1\nbranches: [release]\nfix_ci: { enabled: false }\n");
        s.addPr(1);
        s.required = ["ci"];
        s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
        s.failingAlways = ["removeLabel"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        // #1 is ejected, its label removal retried for good; #2, queued into release meanwhile,
        // merges long before the removal is given up.
        let mergedAt = -1;
        let failedAt = -1;
        run.onCall = (_, name) =>
          Effect.map(now, (at) => {
            if (name === "merge") mergedAt = at;
            if (name === "removeLabel" && failedAt < 0) {
              failedAt = at;
              run.at(at + 1_000, (s) => {
                s.addPr(2);
                s.retarget(2, "release");
                return Effect.flatMap(Queue, (q) => q.wake);
              });
            }
          });
        yield* (yield* Queue).wake;
        yield* run.alarms(() => run.merged().length > 0);
        expect(run.merged()).toEqual([2]);
        expect(failedAt).toBeGreaterThan(-1);
        expect(mergedAt - failedAt).toBeGreaterThan(0);
        expect(mergedAt - failedAt).toBeLessThan(10 * MIN);
      }),
    );
  });

  it.effect("aDueWriteBehindManyWaitingOnesIsMade", () => {
    const run = Run.new(new Fake());
    return against(
      run,
      Effect.gen(function* () {
        const q = yield* QueueStore;
        const t = yield* now;
        // 250 comments that wait on their backoff, then one due.
        for (let n = 1; n <= 250; n++) {
          run.gh.state.addPr(n);
          yield* q.enqueue(
            {
              trunk: Option.some("main"),
              pr: n,
              critical: false,
              group: `g${n}`,
              op: { op: "comment", pr: n, body: "x" },
            },
            t,
          );
        }
        for (const e of yield* q.outbox(1000)) yield* q.retry(e.seq, t + 10 * MIN);
        run.gh.state.addPr(251);
        yield* q.enqueue(
          {
            trunk: Option.some("main"),
            pr: 251,
            critical: false,
            group: "g251",
            op: { op: "comment", pr: 251, body: "due" },
          },
          t,
        );
        yield* q.arm("outbox", t);
        yield* (yield* Queue).runDue;
        expect(run.commentsOn(251)).toEqual(["due"]);
      }),
    );
  });

  it.effect("oneAlarmMakesNoMoreWritesThanItsCapAndGoesOnPastAFailedStep", () => {
    const run = Run.new(new Fake());
    run.config = { writeBudget: 5 };
    return against(
      run,
      Effect.gen(function* () {
        const q = yield* QueueStore;
        const t = yield* now;
        for (let n = 1; n <= 12; n++) {
          run.gh.state.addPr(n);
          yield* q.enqueue(
            {
              trunk: Option.some("main"),
              pr: n,
              critical: false,
              group: `g${n}`,
              op: { op: "comment", pr: n, body: "x" },
            },
            t,
          );
        }
        // A tick that fails, and a webhook's wakeup due after it.
        run.gh.state.failingSnapshots = 1;
        yield* q.arm(Loop.TICK, t);
        yield* q.arm("outbox", t);
        yield* TestClock.adjust(1);
        yield* q.arm("wake", t + 1);
        const alarm = yield* (yield* Queue).runDue.pipe(Effect.result);
        expect(Result.isFailure(alarm)).toBe(true);
        expect(run.gh.writes("stickyComment").length).toBe(5);
        // The webhook's wakeup ran, after the tick failed.
        expect((yield* q.wakeups).some((w) => w.key === "wake")).toBe(false);
      }),
    );
  });

  it.effect("aRunningLaneThatLetsManyGoDequeuesTheRestItself", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addPr(1);
        s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
        for (let n = 2; n <= 14; n++) s.addPr(n);
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        // #1 runs; the rest wait, then all lose their label at once.
        run.at(30_000, (s) => {
          for (let n = 2; n <= 14; n++) s.pr(n).labels = [];
        });
        // One sync while #1 runs, at a poll: its checks pass soon after.
        run.at(70_000, (s) => {
          s.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
        });
        yield* run.tick();
        const events = yield* run.events();
        for (let n = 2; n <= 14; n++) {
          expect(
            events.some(([m, k]) => m === n && k === "dequeued"),
            `#${n}`,
          ).toBe(true);
        }
      }),
    );
  });

  it.effect("aJobCancelledBeforeItStartsIsFinishedAndPruned", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    // The label comes off between the rebase's commit and the job's start.
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "stickyComment" && String(args[2]).startsWith("Rebasing")) {
          run.gh.state.pr(1).labels = [];
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.started).toEqual([]);
        const q = yield* QueueStore;
        const job = Option.getOrThrow(yield* q.job("main/1/1/0"));
        expect(Option.isSome(job.finishedAt)).toBe(true);
      }),
    );
  });

  it.effect("aStatusCommentIdIsLetGoDaysAfterItsPrLeft", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return against(
      run,
      Effect.gen(function* () {
        const q = yield* QueueStore;
        yield* run.tick();
        expect(Option.isSome(yield* q.stickyComment(1))).toBe(true);
        yield* TestClock.adjust("8 days");
        yield* run.tick();
        expect(yield* q.stickyComment(1)).toEqual(Option.none());
      }),
    );
  });

  it.effect("aMergeThatLandedAsItsBoundPassedIsMerged", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    // GitHub says pending for good, but merged the PR meanwhile.
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "merge") run.gh.state.mergePending = 1_000_000;
      });
    run.at(20 * MIN, (s) => {
      s.mergeCommits.set(1, "merge-1");
      s.merged.push(1);
      s.trunk = "merge-1";
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.settle();
        expect((yield* run.kinds(1)).at(-1)).toBe("merged");
        expect(run.gh.writes("merge").length).toBe(1);
      }),
    );
  });

  it.effect("aTickThatFailsEarlyKeepsItsGap", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return against(
      run,
      Effect.gen(function* () {
        const queue = yield* Queue;
        run.gh.state.failingSnapshots = 1;
        expect(Result.isFailure(yield* run.tryTick())).toBe(true);
        const store = yield* RepoStore;
        expect(Option.getOrUndefined(yield* store.meta(Loop.META.tickAt))).toBe(String(yield* now));
        yield* TestClock.adjust(1_000);
        yield* queue.wake;
        yield* queue.runDue;
        const tick = (yield* (yield* QueueStore).wakeups).find((w) => w.key === Loop.TICK);
        expect(tick?.at).toBe((yield* now) - 1_000 + 10_000);
      }),
    );
  });
});
