// The loop's edge cases, each as what must hold, and the known gaps as `fails` tests.
import { describe, expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, Run, seed } from "./support/Run.ts";

const MIN = 60_000;
const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);
const wake = Effect.flatMap(Queue, (q) => q.wake);
const until = (run: Run, at: number) =>
  run.alarms(
    Effect.map(now, (t) => t >= at),
    10_000,
  );
const FAILING_CI = "version: 1\nfix_ci: { enabled: false }\n";
const MARK = `retry-checks:${FAILED}`;
const ejected = (run: Run) =>
  Effect.map(run.exits(), (exits) => exits.filter(([, o]) => o === "ejected"));

describe("the loop's edge cases", () => {
  // the memory of a merge comes before the re-queue.
  it.effect("aReadThatLagsAMergeQueuesNothingAgainOfThePr", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).labels = [TRIGGER, FAILED];
      }),
    );
    let froze = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "removeLabel" && args[1] === 1 && args[2] === TRIGGER && !froze) {
          froze = true;
          // The replica still shows #1 open, with the failed label alone.
          const shown = { ...run.gh.state.pr(1), state: "OPEN" as const, labels: [FAILED] };
          run.gh.state.frozen.set(1, [shown, 2, "both"]);
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* seed((yield* RepoStore).setLabelHead(1, MARK, "old-ejected-head"));
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        yield* run.tick();
        expect(froze).toBe(true);
        expect(yield* run.kinds(1)).not.toContain("requeued");
        expect(run.gh.writes("addLabel")).toEqual([]);
        expect(run.labels(1)).toEqual([]);
        expect(run.commentsOn(1).at(-1)).toMatch(/^Merged as/);
      }),
    );
  });

  // a read that lags the failed label loses the PR no retry mark.
  it.effect("aReadThatLagsAnEjectionKeepsItsRetryMark", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some(FAILING_CI);
        s.addPr(1);
        s.required = ["ci"];
        s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
      }),
    );
    let lagged = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "removeLabel" && args[1] === 1 && args[2] === TRIGGER && !lagged) {
          lagged = true;
          // The failed-label query lags: the next snapshot shows #1 in neither list.
          run.gh.state.frozen.set(1, [{ ...run.gh.state.pr(1), labels: [] }, 1, "failed"]);
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 2 * MIN);
        expect(lagged).toBe(true);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(yield* (yield* RepoStore).labelHead(1, MARK)).toEqual(Option.some("pr-1-r1"));
        run.gh.state.push(1, "green-fix");
        yield* wake;
        yield* until(run, 10 * MIN);
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  // An ejection is recorded in its one commit; a PR merged outside before its failed label went on
  // gets none: a merged PR carries none of the queue's labels.
  it.effect("anEjectionWhoseLabelMeetsAnOutsideMergePutsNoFailedLabelOnIt", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.failNext = ["addLabel"];
      }),
    );
    run.rebase.fail = "conflict";
    let merged = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "addLabel" && !merged) {
          merged = true;
          const s = run.gh.state;
          s.pr(1).state = "MERGED";
          s.pr(1).labels = [];
          s.merged.push(1);
          s.mergeCommits.set(1, "outside-sha");
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.quiet();
        expect(merged).toBe(true);
        expect(run.labels(1)).not.toContain(FAILED);
        expect((yield* ejected(run)).map(([n]) => n)).toEqual([1]);
      }),
    );
  });

  // At the job's error bound in an outage of GitHub's, the ejection is recorded in its one commit,
  // which needs nothing of GitHub; its labels wait for GitHub, and every read shows them as decided.
  it.effect("anEjectionAtTheJobErrorBoundInAnOutageIsRecordedOnce", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.outage = Number.MAX_SAFE_INTEGER;
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 35 * MIN);
        expect((yield* ejected(run)).map(([n]) => n)).toEqual([1]);
        expect(run.labels(1)).toEqual([TRIGGER]);
        expect(yield* run.lane()).toEqual([]);
      }),
    );
  });

  it.effect("aRejectedMergesEjectionIsRecordedOnceThoughThePrIsClosedBeforeItsLabels", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.mergePending = 2;
        s.rejects = [1];
        s.failNext = ["addLabel"];
      }),
    );
    let closed = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "addLabel" && !closed) {
          closed = true;
          run.gh.state.pr(1).labels = [];
          run.gh.state.pr(1).state = "CLOSED";
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.quiet();
        expect(closed).toBe(true);
        expect((yield* ejected(run)).map(([n]) => n)).toEqual([1]);
      }),
    );
  });

  // A rejected merge ejects the PR in one commit, whatever its label writes meet: GitHub refusing
  // the trigger's removal once only delays it.
  it.effect("aRejectedMergeIsEjectedWhateverItsLabelWritesMeet", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.rejectsOnce = [1];
        s.failNext = ["removeLabel"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.quiet();
        expect(run.gh.writes("merge")).toHaveLength(1);
        expect(run.merged()).toEqual([]);
        expect(run.labels(1)).toEqual([FAILED]);
        expect((yield* run.exits()).map(([n, o]) => [n, o])).toEqual([[1, "ejected"]]);
      }),
    );
  });

  it.effect("aPushAfterAHalfWrittenEjectionMergesWithNoFailedLabel", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some(FAILING_CI);
        s.addPr(1);
        s.required = ["ci"];
        s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
        s.checksOn.set("pr-1-r2", new Map([["ci", "Passed"]]));
        s.failNext = ["removeLabel"];
      }),
    );
    let pushed = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "removeLabel" && !pushed) {
          pushed = true;
          run.gh.state.push(1, "author-fix");
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.quiet();
        expect(run.merged()).toEqual([1]);
        expect(run.labels(1)).toEqual([]);
      }),
    );
  });

  // the body names the issues before the merge is asked for, and never after.
  it.effect("theBodyIsWrittenBeforeTheMergeOrNotAtAll", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.commitMessages.set(1, ["feat: x\n\nFixes #9"]);
        s.failNext = ["setBody"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.quiet();
        const merge = run.gh.log.findIndex(([name]) => name === "merge");
        const bodies = run.gh.log.flatMap(([name], i) => (name === "setBody" ? [i] : []));
        expect(run.merged()).toEqual([1]);
        expect(bodies.length).toBeGreaterThan(0);
        expect(bodies.every((i) => i < merge)).toBe(true);
      }),
    );
  });

  // a read that fails on one failed PR skips it, as a refused write does.
  it.effect("aReQueueReadThatFailsSkipsItsPrAndKeepsTheOthers", () => {
    const run = Run.new(
      new Fake((s) => {
        for (const n of [1, 2]) {
          s.addPr(n);
          s.pr(n).labels = [FAILED];
          s.push(n, `new-${n}`);
        }
      }),
    );
    let failed2 = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        // #2's head, read from its branch, fails once.
        if (name === "branchSha" && args[1] === "pr-2" && !failed2) {
          failed2 = true;
          run.gh.state.failNext.push("branchSha");
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* seed(store.setLabelHead(1, MARK, "old"));
        yield* seed(store.setLabelHead(2, MARK, "old"));
        yield* wake;
        yield* run.quiet();
        expect(failed2).toBe(true);
        expect([...run.merged()].sort()).toEqual([1, 2]);
        expect(yield* run.kinds(1)).toContain("requeued");
        expect(run.commentsOn(1).some((c) => c.startsWith("CI on the new head"))).toBe(true);
        expect(yield* run.kinds(2)).toContain("requeued");
      }),
    );
  });

  // A same-repo PR's head is its branch's, not its pull ref, which lags.
  it.effect("aReQueueReadsTheBranchNotAPullRefThatLags", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).labels = [FAILED];
        s.push(1, "h1");
        s.pullRefLagReads = 5;
        s.push(1, "h2");
        s.checksOn.set("h1", new Map([["ci", "Passed"]]));
        s.checksOn.set("h2", new Map([["ci", "Pending"]]));
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* seed((yield* RepoStore).setLabelHead(1, MARK, "old"));
        yield* run.tick();
        expect(run.gh.writes("addLabel")).toEqual([]);
      }),
    );
  });

  it.effect("aPushJustBeforeTheMergeIsSeenThoughThePullRefLags", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    let pushed = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        // The intent's step reads the commits last; the author pushes, the pull ref lags.
        if (name === "commitMessages" && !pushed) {
          pushed = true;
          run.gh.state.pullRefLagReads = 5;
          run.gh.state.push(1, "author-push");
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(pushed).toBe(true);
        const kinds = yield* run.kinds(1);
        expect(kinds).toContain("head-moved");
        expect(kinds).not.toContain("ejected");
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  // a PR merged outside the queue is remembered as merged.
  it.effect("aPrMergedOutsideIsNotTakenBackByAReadThatStillShowsItOpen", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.checks.set("ci", "Pending");
      }),
    );
    run.at(20_000, (s) => {
      s.pr(1).state = "MERGED";
      s.merged.push(1);
      s.mergeCommits.set(1, "ext-1");
      s.frozen.set(1, [{ ...s.pr(1), state: "OPEN", labels: [TRIGGER] }, 2, "both"]);
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 5 * MIN);
        const exits = yield* run.exits();
        expect(exits).toEqual([[1, "merged-outside", "PR 1"]]);
        expect(run.commentsOn(1).at(-1)).toMatch(/^Merged outside MergeLoop/);
      }),
    );
  });
});

// Not fixed: the Rust's own `pushDuringInitialRebaseDoesNotBlameTheUnjudgedFix` ejects a PR pushed
// to during its rebase, and a step tried again cannot be told from its first try without state.
describe("the loop's known gaps", () => {
  it.effect.fails(
    "knownGap: a retried ejection after a rebase sees a push meanwhile and runs again",
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.failNext = ["addLabel"];
        }),
      );
      run.rebase.fail = "conflict";
      let pushed = false;
      run.onCall = (_, name) =>
        Effect.sync(() => {
          if (name === "addLabel" && !pushed) {
            pushed = true;
            run.rebase.fail = undefined;
            run.gh.state.push(1, "author-fixed-conflict");
          }
        });
      return against(
        run,
        Effect.gen(function* () {
          yield* wake;
          yield* run.quiet();
          expect(pushed).toBe(true);
          expect(run.merged()).toEqual([1]);
          expect(run.labels(1)).toEqual([]);
          expect(yield* ejected(run)).toEqual([]);
        }),
      );
    },
  );
});

// A known gap: a rejected merge whose ejection labels GitHub refuses runs into the pending-merge
// bound, and its job starts over, half an hour on; the Rust ran it again at the next tick.
describe("a rejected merge whose labels are refused", () => {
  // A rejected merge whose trigger removal GitHub refuses for half an hour is ejected once; it stays
  // out of the queue as decided meanwhile, and the removal is made once GitHub takes it.
  it.effect("aRejectedMergeWhoseRemovalIsRefusedAWhileIsEjectedOnceAndStaysOut", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.mergePending = 2;
        s.rejectsOnce = [1];
        s.failingAlways = ["removeLabel"];
      }),
    );
    run.at(35 * MIN, (s) => {
      s.failingAlways = [];
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 40 * MIN);
        expect(run.rebase.started).toHaveLength(1);
        expect(run.merged()).toEqual([]);
        expect((yield* run.kinds(1)).filter((k) => k === "ejected")).toEqual(["ejected"]);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(yield* run.lane()).toEqual([]);
      }),
    );
  });
});

describe("the loop's edge cases, more", () => {
  it.effect("aMergeRejectedWhoseRemovalIsRefusedIsEjectedOnceAndTheLaneIsFree", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.rejects = [1];
        s.failingAlways = ["removeLabel"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 100 * MIN);
        const kinds = yield* run.kinds(1);
        expect(kinds.filter((k) => k === "enqueued")).toHaveLength(1);
        expect(kinds.filter((k) => k === "ejected")).toHaveLength(1);
        expect(run.rebase.started).toHaveLength(1);
        expect(run.gh.writes("merge")).toHaveLength(1);
        expect(run.labels(1)).toEqual([TRIGGER, FAILED]);
        expect(yield* run.lane()).toEqual([]);
      }),
    );
  });

  // Ejected once, its trigger's removal refused, then retargeted: the PR stays out of the queue as
  // decided until a person changes its labels; it joins no lane.
  it.effect("aPrEjectedThenRetargetedWhileItsRemovalIsRefusedJoinsNoLane", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addBranch("release");
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addPr(1);
        s.rejects = [1];
        s.failingAlways = ["removeLabel"];
      }),
    );
    let retargeted = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "removeLabel" && !retargeted) {
          retargeted = true;
          run.gh.state.retarget(1, "release");
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 35 * MIN);
        expect((yield* run.kinds(1)).filter((k) => k === "ejected")).toEqual(["ejected"]);
        expect(yield* run.laneInto("release")).toEqual(Option.none());
      }),
    );
  });

  it.effect("aJobErrorEjectionWhoseRemovalIsRefusedIsRecordedOnce", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.mergePending = 1_000_000;
        s.failingAlways = ["removeLabel"];
      }),
    );
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "merge") run.gh.state.mergePending = 1_000_000;
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 100 * MIN);
        const kinds = yield* run.kinds(1);
        expect(kinds.filter((k) => k === "enqueued")).toHaveLength(1);
        expect(kinds.filter((k) => k === "ejected")).toHaveLength(1);
        expect(run.labels(1)).toEqual([TRIGGER, FAILED]);
        expect(yield* run.lane()).toEqual([]);
      }),
    );
  });

  it.effect("aChecksEjectionOnALaggingPrWhoseRemovalIsRefusedIsRecordedOnce", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some(FAILING_CI);
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
        s.lagReads = 3;
        s.failingAlways = ["removeLabel"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 70 * MIN);
        const kinds = yield* run.kinds(1);
        expect(kinds.filter((k) => k === "enqueued")).toHaveLength(1);
        expect(kinds.filter((k) => k === "ejected")).toHaveLength(1);
        expect(run.rebase.started).toHaveLength(1);
        expect(run.labels(1)).toEqual([TRIGGER, FAILED]);
        expect(yield* run.lane()).toEqual([]);
      }),
    );
  });

  // A re-queue whose failed label GitHub will not take off is queued, as decided, and merges; the
  // removal is tried a bounded number of times.
  it.effect("aReQueueWhoseFailedLabelStaysIsQueuedAsDecided", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).labels = [FAILED];
        s.push(1, "new-1");
        s.failingAlways = ["removeLabel"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* seed((yield* RepoStore).setLabelHead(1, MARK, "old"));
        yield* wake;
        yield* until(run, 15 * MIN);
        expect(run.merged()).toEqual([1]);
        const tries = run.gh.writes("removeLabel").filter(([, l]) => l === FAILED).length;
        expect(tries).toBeGreaterThanOrEqual(1);
        expect(tries).toBeLessThanOrEqual(10);
      }),
    );
  });

  it.effect("anEjectionWhoseFailedLabelIsRefusedOnceKeepsItsMark", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some(FAILING_CI);
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
        s.failNext = ["addLabel"];
      }),
    );
    let failedAt = -1;
    run.onCall = (_, name) =>
      Effect.map(now, (at) => {
        if (name === "addLabel" && failedAt < 0) {
          failedAt = at;
          run.at(at + 15_000, () => wake);
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 5 * MIN);
        expect(yield* (yield* RepoStore).labelHead(1, MARK)).toEqual(Option.some("pr-1-r1"));
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });

  it.effect("aHalfWrittenReQueuePushedToIsQueuedAndRebased", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some(FAILING_CI);
        s.addPr(1);
        s.pr(1).labels = [FAILED];
        s.push(1, "new-1");
        s.required = ["ci"];
        s.checksOn.set("new-1", new Map([["ci", "Passed"]]));
        s.failNext = ["removeLabel"];
      }),
    );
    let pushed = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "removeLabel" && !pushed) {
          pushed = true;
          run.gh.state.push(1, "new-2");
          run.gh.state.checksOn.set("new-2", new Map([["ci", "Pending"]]));
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* seed((yield* RepoStore).setLabelHead(1, MARK, "old"));
        yield* wake;
        yield* until(run, 5 * MIN);
        expect(yield* run.kinds(1)).toContain("enqueued");
        expect(run.merged()).toEqual([1]);
        expect(run.labels(1)).toEqual([]);
      }),
    );
  });

  it.effect("aPersonsRemovalOfTheTriggerIsNeverUndone", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).labels = [TRIGGER, FAILED];
      }),
    );
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "pullRequest") run.gh.state.pr(1).labels = [FAILED];
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.quiet();
        expect(run.merged()).toEqual([]);
        expect(run.gh.writes("addLabel")).toEqual([]);
        expect(yield* run.kinds(1)).toContain("cancelled");
      }),
    );
  });

  // A re-queue's label GitHub refuses once is made again by the outbox, with its backoff: the
  // re-queue itself is decided once.
  it.effect("aReQueueRefusedOnceIsDecidedOnceAndWrittenAgain", () => {
    const run = Run.new(
      new Fake((s) => {
        for (let n = 1; n <= 21; n++) {
          s.addPr(n);
          s.pr(n).labels = [FAILED];
          s.push(n, `new-${n}`);
        }
      }),
    );
    let refused = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "addLabel" && args[1] === 1 && !refused) {
          refused = true;
          run.gh.state.failNext.push("addLabel");
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        for (let n = 1; n <= 21; n++) yield* seed(store.setLabelHead(n, MARK, "old"));
        yield* wake;
        yield* until(run, 3 * MIN);
        expect(refused).toBe(true);
        expect((yield* run.kinds(1)).filter((k) => k === "requeued")).toEqual(["requeued"]);
        expect(run.gh.writes("addLabel").filter(([n]) => n === 1).length).toBeGreaterThanOrEqual(1);
      }),
    );
  });

  // The ejection was decided before the outside merge: its record stands, and the merged PR gets no
  // failed label.
  it.effect("anEjectionBeforeAnOutsideMergeStandsAndPutsNoFailedLabel", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some(FAILING_CI);
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
        s.failNext = ["addLabel"];
      }),
    );
    let merged = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "addLabel" && !merged) {
          merged = true;
          run.gh.state.pr(1).state = "MERGED";
          run.gh.state.merged.push(1);
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.quiet();
        expect(run.labels(1)).not.toContain(FAILED);
        expect(yield* run.kinds(1)).toContain("ejected");
        expect(yield* run.kinds(1)).not.toContain("merged-outside");
      }),
    );
  });

  it.effect("aCancelWhoseRemovalsAreRefusedCancelsCleanly", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.failingAlways = ["removeLabel"];
      }),
    );
    run.rebase.custom = (job, gh) => {
      const result = run.rebase.rebase(job, "resolve");
      gh.state.pr(1).labels = [];
      return { result };
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.quiet();
        expect(yield* run.exits()).toEqual([[1, "cancelled", "PR 1"]]);
        expect(run.commentsOn(1).at(-1)).toMatch(/^Left the queue/);
      }),
    );
  });

  it.effect("aFlappingPrWhoseCommentsAreRefusedPilesUpNoRows", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).isDraft = true;
        s.addPr(2);
        s.checksOn.set("pr-2-r1", new Map([["ci", "Pending"]]));
        s.failingAlways = ["stickyComment"];
      }),
    );
    for (let t = 65_000; t <= 40 * MIN; t += 65_000) {
      run.at(t, (s) => {
        s.pr(1).isDraft = !s.pr(1).isDraft;
      });
    }
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 40 * MIN);
        const rows = yield* (yield* QueueStore).outbox(1000);
        expect(rows.filter((r) => r.pr === 1).length).toBeLessThanOrEqual(2);
      }),
    );
  });
});
