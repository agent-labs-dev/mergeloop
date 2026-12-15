// Who is in the queue, as the Rust decides it: GitHub's labels, read fresh each tick, as the queue
// decided them. The queue's own label writes go out after the commit that records why, and one
// GitHub refuses ends nothing a second time: the Rust's three gaps there are closed.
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
        // It joins once GitHub shows the trigger the re-queue put on: the next tick.
        yield* TestClock.adjust(MIN);
        yield* run.tick();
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
  it.effect("aReQueueWhoseFailedLabelRemovalIsRefusedOnceIsMadeAgain", () => {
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
        // The re-queue is recorded with its labels to write; the failed label's removal GitHub
        // refused once is made again.
        expect(yield* run.kinds(1)).toContain("requeued");
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        expect(run.labels(1)).toEqual([]);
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
describe("the queue's own label writes", () => {
  // A merged PR's labels are never read again, so no read settles its writes: they go a day after
  // they were made, as the rest of what a merge leaves.
  it.effect("aMergedPrsLabelWritesGoADayAfterTheyWereMade", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        const q = yield* QueueStore;
        const made = yield* q.labelEffects;
        expect(made.length).toBeGreaterThan(0);
        expect(made.every((e) => e.pr === 1 && Option.isNone(e.settled))).toBe(true);
        yield* TestClock.adjust(Duration.hours(23));
        yield* run.tick();
        expect((yield* q.labelEffects).length).toBe(made.length);
        yield* TestClock.adjust(Duration.hours(2));
        yield* run.tick();
        expect(yield* q.labelEffects).toEqual([]);
      }),
    );
  });
});

describe("a label write GitHub refuses", () => {
  // An ejection whose trigger removal GitHub keeps refusing is recorded and explained as any, in
  // its one commit; the lane goes on, and the PR behind it merges. The write is tried again, and
  // once refused for good every read shows the PR as the queue decided it: out of the queue, until
  // a person changes its labels. The Rust held its lane, running the job again each tick.
  it.effect("anEjectionGitHubKeepsRefusingEndsAndTheLaneGoesOn", () => {
    const run = Run.new(new Fake(oneFailsOnePasses));
    const refused = refuseRemovalsFrom1(run);
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 60 * MIN);
        expect(run.merged()).toEqual([2]);
        expect((yield* run.kinds(1)).filter((k) => k === "ejected")).toEqual(["ejected"]);
        expect((yield* run.kinds(1)).filter((k) => k === "enqueued")).toEqual(["enqueued"]);
        expect(refused()).toBeGreaterThan(5);
        expect(run.labels(1)).toEqual([TRIGGER, FAILED]);
        expect(yield* run.lane()).toEqual([]);
      }),
    );
  });

  // A merge whose clean-up GitHub keeps refusing is recorded as merged, and the PR behind it merges.
  it.effect("aMergesCleanUpGitHubKeepsRefusingIsMergedAndTheLaneGoesOn", () => {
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
        expect(run.gh.writes("merge")).toHaveLength(2);
        expect(yield* run.kinds(1)).toContain("merged");
      }),
    );
  });

  // A re-queue whose trigger GitHub keeps refusing is recorded once, and the PR never joins: the
  // queue takes in only a PR GitHub itself shows labeled.
  it.effect("aReQueueGitHubKeepsRefusingIsRecordedOnceAndNeverJoins", () => {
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
        expect((yield* run.kinds(1)).filter((k) => k === "requeued")).toEqual(["requeued"]);
        expect(yield* run.kinds(1)).not.toContain("enqueued");
        expect(run.merged()).toEqual([]);
      }),
    );
  });
});
