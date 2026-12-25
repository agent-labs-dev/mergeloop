// Who is in the queue, as the Rust decides it: GitHub's labels, read fresh each tick. The queue's
// own label writes are made where the Rust makes them, and a write GitHub refuses does what the
// Rust's does. Three fixes over the Rust, each a test that fails without it; and the Rust's known
// gaps, each a test that shows it.
import { describe, expect, it } from "@effect/vitest";
import { Loop, Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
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
    5_000,
  );
const FAILING_CI = "version: 1\nfix_ci: { enabled: false }\n";
const MARK = `retry-checks:${FAILED}`;

/** #1's checks fail on its rebased head, and #2's pass: both queued on `main`. */
const oneFailsOnePasses = (s: Fake["state"]) => {
  s.config = Option.some(FAILING_CI);
  s.required = ["ci"];
  s.addPr(1);
  s.addPr(2);
  s.checks.clear();
  s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
  s.checksOn.set("pr-2-r1", new Map([["ci", "Passed"]]));
  s.checksOn.set("pr-2-r2", new Map([["ci", "Passed"]]));
};

/** GitHub refuses every removal of a label from #1, and nothing else. */
const refuseRemovalsFrom1 = (run: Run) => {
  let refused = 0;
  run.onCall = (_, name, args) =>
    Effect.sync(() => {
      if (name === "removeLabel" && args[1] === 1) {
        refused += 1;
        run.gh.state.failNext.push("removeLabel");
      }
    });
  return () => refused;
};

describe("who is in the queue", () => {
  it.effect("anOpenPrWithoutTheTriggerLabelIsNotQueued", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).labels = [];
        s.addPr(2);
        s.pr(2).labels = [FAILED];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([]);
        expect(yield* run.lane()).toEqual([]);
      }),
    );
  });

  // Fix 1. The Rust takes the trigger label off, then puts the failed one on: a failure between
  // left a PR with neither, which the step tried again reads as a person taking it out.
  it.effect("anEjectionPutsTheFailedLabelOnBeforeItTakesTheTriggerOff", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some(FAILING_CI);
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
      }),
    );
    let first: string | undefined;
    let sawNeither = false;
    run.onCall = (_, name, args) =>
      Effect.gen(function* () {
        const s = run.gh.state;
        if (name === "snapshot") {
          const labels = s.pr(1).labels;
          sawNeither ||= !labels.includes(TRIGGER) && !labels.includes(FAILED);
        }
        if ((name === "addLabel" || name === "removeLabel") && args[1] === 1 && !first) {
          // The ejection's second label write fails once, whichever it is; a tick reads between.
          first = name;
          s.failNext.push(name === "addLabel" ? "removeLabel" : "addLabel");
          run.at((yield* now) + 15_000, () => wake);
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10 * MIN);
        expect(first).toBe("addLabel");
        expect(sawNeither).toBe(false);
        const kinds = yield* run.kinds(1);
        expect(kinds).toContain("ejected");
        expect(kinds).not.toContain("cancelled");
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.commentsOn(1).at(-1)).toMatch(/^Ejected/);
        const store = yield* RepoStore;
        expect(yield* store.labelHead(1, MARK)).toEqual(Option.some("pr-1-r1"));
      }),
    );
  });

  // Fix 2. The Rust judged the head the snapshot reported, which may lag behind a push.
  it.effect("aReQueueGoesByTheBranchsHeadNotALaggingSnapshots", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).labels = [FAILED];
        s.push(1, "h1");
        s.checksOn.set("h1", new Map([["ci", "Passed"]]));
        // The snapshot still shows `h1`, green, when the author has pushed `h2`.
        s.freeze(1, 2);
        s.push(1, "h2");
        s.checksOn.set("h2", new Map([["ci", "Pending"]]));
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* seed((yield* RepoStore).setLabelHead(1, MARK, "old"));
        yield* run.tick();
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.gh.writes("addLabel")).toEqual([]);
        expect(run.labels(1)).toEqual([FAILED]);
        // Once `h2` passes, it is queued again, and merges.
        run.gh.state.checksOn.set("h2", new Map([["ci", "Passed"]]));
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* run.kinds(1)).toContain("requeued");
        expect(run.merged()).toEqual([1]);
      }),
    );
  });

  // Fix 3. GitHub's replicas lag a merge: a read that still shows the PR open, labeled, must not
  // queue it again. The Rust has no such memory.
  it.effect("aPrTheQueueMergedIsNotTakenBackByAReadThatStillShowsItOpen", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "merge" && args[1] === 1) run.gh.state.freeze(1, 3);
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        for (let i = 0; i < 3; i++) {
          yield* TestClock.adjust(MIN);
          yield* run.tick();
        }
        expect(run.gh.state.frozen.size).toBe(0);
        const kinds = yield* run.kinds(1);
        expect(kinds.filter((k) => k === "enqueued")).toEqual(["enqueued"]);
        expect(kinds.at(-1)).toBe("merged");
        expect(run.commentsOn(1).at(-1)).toMatch(/^Merged as/);
      }),
    );
  });

  // The Rust's way with a re-queue half written: the trigger label went on, the failed one did not
  // come off. The PR is queued as GitHub shows it, with both, until it merges.
  it.effect("aReQueueHalfWrittenIsQueuedAsGitHubShowsIt", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).labels = [FAILED];
        s.push(1, "new");
        s.failNext = ["removeLabel"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* seed((yield* RepoStore).setLabelHead(1, MARK, "old"));
        yield* run.tick();
        expect(run.labels(1)).toEqual([FAILED, TRIGGER]);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        // The merge takes the failed label off with the others.
        expect(run.labels(1)).toEqual([]);
        expect(yield* run.kinds(1)).not.toContain("requeued");
      }),
    );
  });

  // A cancel takes the label off the PRs that still carry it. The one a person unlabeled needs no
  // write: one GitHub refused would hold the lane each poll, where the Rust's next tick dequeues it.
  it.effect("aCancelWritesNoLabelThePrDoesNotCarry", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
      }),
    );
    run.rebase.custom = (job, gh) => {
      const result = run.rebase.rebase(job, "resolve");
      if (job.number === 1) gh.state.pr(1).labels = [];
      return { result };
    };
    refuseRemovalsFrom1(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10 * MIN);
        expect(yield* run.exits()).toEqual([
          [1, "cancelled", "PR 1"],
          [2, "merged", "PR 2"],
        ]);
        expect(run.gh.writes("removeLabel").filter(([n]) => n === 1)).toEqual([]);
      }),
    );
  });

  // Written where it is not found: a person took the trigger label off as the ejection wrote.
  it.effect("anEjectionWhoseTriggerLabelIsGoneAlreadyIsWritten", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some(FAILING_CI);
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
      }),
    );
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "addLabel" && args[2] === FAILED) {
          run.gh.state.pr(1).labels = run.gh.state.pr(1).labels.filter((l) => l !== TRIGGER);
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.exits()).toEqual([[1, "ejected", "PR 1"]]);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });

  it.effect("theMemoryOfAMergeGoesAfterItsTime", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return against(
      run,
      Effect.gen(function* () {
        const q = yield* QueueStore;
        yield* run.tick();
        expect(yield* q.mergedRecently(0)).toEqual([1]);
        yield* TestClock.adjust(Duration.toMillis(Loop.MERGED_FOR));
        yield* run.tick();
        expect(yield* q.mergedRecently(0)).toEqual([]);
      }),
    );
  });
});

// The Rust's known gaps, kept as the Rust has them. Each is shown twice: as it behaves now, and,
// marked `fails`, as a fix would have it behave, so the fix has a test to turn green.
describe("known gaps, as the Rust's", () => {
  // Gap 1. An ejection whose labels GitHub keeps refusing holds its lane on that PR, tried again
  // each poll, for as long as GitHub refuses. The Rust ran the PR's whole job again each tick; the
  // lane here keeps the job's result and tries only the step that writes the labels.
  it.effect("anEjectionGitHubKeepsRefusingHoldsItsLaneTriedOnceAPoll", () => {
    const run = Run.new(new Fake(oneFailsOnePasses));
    const refused = refuseRemovalsFrom1(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 60 * MIN);
        expect(run.merged()).toEqual([]);
        expect(yield* run.lane()).toEqual([
          [1, "Active"],
          [2, "Waiting"],
        ]);
        expect(refused()).toBeGreaterThan(50);
        expect(refused()).toBeLessThanOrEqual(61);
        // The rebase ran once: the job's result is kept.
        expect(run.rebase.started).toHaveLength(1);
        expect(run.labels(1)).toEqual([TRIGGER, FAILED]);
      }),
    );
  });

  it.effect.fails("knownGap: a PR behind an ejection GitHub keeps refusing still merges", () => {
    const run = Run.new(new Fake(oneFailsOnePasses));
    refuseRemovalsFrom1(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 60 * MIN);
        expect(run.merged()).toEqual([2]);
      }),
    );
  });

  // Gap 2. A merge whose clean-up GitHub keeps refusing holds its lane the same way: the merge is
  // seen through again each poll, its labels written again, and the next PR waits.
  it.effect("aMergesCleanUpGitHubKeepsRefusingHoldsItsLaneTriedOnceAPoll", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
      }),
    );
    const refused = refuseRemovalsFrom1(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 60 * MIN);
        expect(run.merged()).toEqual([1]);
        expect(run.gh.writes("merge")).toHaveLength(1);
        expect(refused()).toBeGreaterThan(50);
        expect(refused()).toBeLessThanOrEqual(61);
        expect(yield* run.kinds(1)).not.toContain("merged");
        expect(yield* run.lane()).toEqual([
          [1, "Active"],
          [2, "Waiting"],
        ]);
      }),
    );
  });

  it.effect.fails(
    "knownGap: a PR behind a merge whose clean-up GitHub refuses still merges",
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.addPr(1);
          s.addPr(2);
        }),
      );
      refuseRemovalsFrom1(run);
      return against(
        run,
        Effect.gen(function* () {
          yield* wake;
          yield* until(run, 60 * MIN);
          expect(run.merged()).toEqual([1, 2]);
        }),
      );
    },
  );

  // Gap 3. A re-queue GitHub keeps refusing is tried at every tick, for as long as it refuses, and
  // nobody is told. The Rust failed the whole tick; here only that PR is skipped for the tick.
  it.effect("aReQueueGitHubKeepsRefusingIsTriedEveryTickAndSaysNothing", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).labels = [FAILED];
        s.push(1, "new-1");
        s.failingAlways = ["addLabel"];
      }),
    );
    let adds = 0;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "addLabel") adds += 1;
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* seed((yield* RepoStore).setLabelHead(1, MARK, "old"));
        yield* wake;
        yield* until(run, 30 * MIN);
        expect(adds).toBeGreaterThan(25);
        expect(run.commentsOn(1)).toEqual([]);
        expect(run.labels(1)).toEqual([FAILED]);
      }),
    );
  });

  it.effect.fails("knownGap: a re-queue GitHub keeps refusing says so on the PR", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).labels = [FAILED];
        s.push(1, "new-1");
        s.failingAlways = ["addLabel"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* seed((yield* RepoStore).setLabelHead(1, MARK, "old"));
        yield* wake;
        yield* until(run, 30 * MIN);
        expect(run.commentsOn(1).length).toBeGreaterThan(0);
      }),
    );
  });
});
