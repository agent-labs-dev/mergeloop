// A stack as one unit of the queue, beyond the Rust's own tests: it is in or out as a whole, its
// labels are a tick's to write, a refused write holds nothing else, and a stop half-way through its
// writes leaves what the next read understands.
import { describe, expect, it } from "@effect/vitest";
import { Loop, Pending, Queue } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, REPO, Run } from "./support/Run.ts";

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
const exits = (run: Run) => Effect.map(run.exits(), (es) => es.map(([n, o]) => [n, o] as const));

describe("a stack as one unit", () => {
  // Rule 1: the read while a job runs writes no label; the stack is left to the tick.
  it.effect("aReadWhileAJobRunsLeavesAStackToLabelToTheTick", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [2])));
    return against(
      run,
      Effect.gen(function* () {
        const p = new Pending("sync", 0);
        const read = Option.getOrThrow(yield* Loop.readRepo(REPO, p, false));
        expect(run.gh.log).toEqual([]);
        expect(read.units).toEqual([]);
        expect(read.left).toEqual([10]);
      }),
    );
  });

  it.effect("aStackLabeledWhileAnotherRunsIsLabeledByATickAndMerges", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(5);
        s.checksOn.set("pr-5-r1", new Map([["ci", "Pending"]]));
      }),
    );
    run.at(MIN, (s) => s.addStack(10, [1, 2], [2]));
    run.at(5 * MIN, (s) => {
      s.checksOn.set("pr-5-r1", new Map([["ci", "Passed"]]));
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.alarms(() => run.merged().length === 3, 2_000);
        expect(run.merged()).toEqual([5, 1, 2]);
        expect(run.gh.writes("addLabel")).toEqual([[1, TRIGGER]]);
        for (const n of [1, 2]) expect(run.labels(n)).toEqual([]);
      }),
    );
  });

  // Rule 2: a stack whose layer's label GitHub refuses once waits for it, the label made again,
  // and holds nothing else.
  it.effect("aStackWhoseLabelGitHubRefusesOnceIsQueuedAsDecidedAndHoldsNoOther", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(3);
        s.addStack(10, [1, 2], [2]);
        s.failNext = ["addLabel"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        // The stack waits for GitHub to show the label on its layer, made again; #3, behind it,
        // is not held meanwhile.
        yield* run.tick();
        yield* run.tick();
        expect(run.merged()).toEqual([3, 1, 2]);
      }),
    );
  });

  // A person takes the label off one layer of a waiting stack; GitHub refuses the other's removal
  // once. The stack leaves in one commit; the removal is made again, and nothing labels it again.
  it.effect("aStackTakenOutWhoseRemovalGitHubRefusesIsNeverLabeledAgain", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [1, 2]);
        s.pr(1).isDraft = true;
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[10, "Held(Layer { number: 1, hold: Draft })"]]);
        run.gh.state.pr(2).labels = [];
        run.gh.state.failNext = ["removeLabel"];
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        for (let i = 0; i < 3; i++) {
          yield* TestClock.adjust(MIN);
          yield* run.tick();
        }
        expect(run.labels(1)).toEqual([]);
        expect(run.labels(2)).toEqual([]);
        expect(yield* run.lane()).toEqual([]);
        expect(run.gh.writes("addLabel")).toEqual([]);
        expect(yield* exits(run)).toEqual([
          [1, "dequeued"],
          [2, "dequeued"],
        ]);
      }),
    );
  });

  // a cancel where a layer loses its label as the cancel writes.
  it.effect("aCancelWhereALayerLosesItsLabelMidwayLeavesNoLayerLabeled", () => {
    const run = Run.onTheLane(new Fake((s) => s.addStack(10, [1, 2, 3], [1, 2, 3])));
    run.gh.andThen((s) => {
      s.checksOn.set(s.head(1), new Map([["ci", "Pending"]]));
      s.pr(1).labels = [];
    });
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "removeLabel" && args[1] === 2) run.gh.state.pr(3).labels = [];
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        for (const n of [1, 2, 3]) {
          expect((yield* run.kinds(n)).at(-1)).toBe("cancelled");
          expect(run.labels(n)).toEqual([]);
        }
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.gh.writes("addLabel")).toEqual([]);
        expect(yield* run.lane()).toEqual([]);
      }),
    );
  });

  // Rule 3 on an ejection: every layer gets `failed` before any loses the trigger. A refusal after
  // one layer lost it reads, on the step tried again, as the ejection it was, differing from the
  // Rust on purpose, whose next tick reads a person taking the stack out: the decision is kept
  // before the first label. Every layer carries `failed`, and the retry mark, written first, stays.
  const halfEjected = () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.config = Option.some(FAILING_CI);
        s.addStack(10, [1, 2], [2]);
        s.required = ["ci"];
        s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
      }),
    );
    let removals = 0;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        // The second layer's trigger removal is refused once.
        if (name === "removeLabel" && ++removals === 2) run.gh.state.failNext.push("removeLabel");
      });
    return run;
  };

  it.effect("aStackEjectionRefusedHalfWayIsStillEjectedWithFailedOnEveryLayer", () => {
    const run = halfEjected();
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10 * MIN);
        expect(yield* exits(run)).toEqual([
          [1, "ejected"],
          [2, "ejected"],
        ]);
        for (const n of [1, 2]) expect(run.labels(n)).toEqual([FAILED]);
        const store = yield* RepoStore;
        expect(yield* store.labelHead(1, `retry-checks:${FAILED}`)).toEqual(Option.some("pr-1-r1"));
      }),
    );
  });

  // Every layer gets `failed` before any loses the trigger: a refusal of the second layer's
  // `failed` leaves every layer labeled, so the step tried again ejects the stack whole.
  it.effect("aStackEjectionWhoseSecondFailedLabelIsRefusedIsEjectedWhole", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.config = Option.some(FAILING_CI);
        s.addStack(10, [1, 2], [1, 2]);
        s.required = ["ci"];
        s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
      }),
    );
    let adds = 0;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "addLabel" && args[2] === FAILED && ++adds === 2) {
          run.gh.state.failNext.push("addLabel");
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10 * MIN);
        expect(yield* exits(run)).toEqual([
          [1, "ejected"],
          [2, "ejected"],
        ]);
        for (const n of [1, 2]) expect(run.labels(n)).toEqual([FAILED]);
      }),
    );
  });

  // Differs from the Rust on purpose: a removal GitHub refuses once holds nothing. The stack
  // GitHub would not merge is ejected in one commit, its removal made again, and it waits for a
  // person to label it again; then its merge takes the failed label off every layer.
  it.effect("aMergeOfAStackTakesFailedOffEveryLayer", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [2]);
        s.rejectsOnce = [1];
        s.failNext = ["removeLabel"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.quiet();
        expect(run.merged()).toEqual([]);
        for (const n of [1, 2]) expect(run.labels(n)).toEqual([FAILED]);
        yield* TestClock.adjust(MIN);
        run.gh.state.pr(2).labels = [FAILED, TRIGGER];
        yield* wake;
        yield* run.quiet();
        expect(run.merged()).toEqual([1, 2]);
        for (const n of [1, 2]) expect(run.labels(n)).toEqual([]);
      }),
    );
  });

  it.effect("aMergedStackIsNotTakenBackByAReadThatShowsALayerOpen", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [2])));
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "merge") {
          run.gh.state.freeze(1, 3);
          run.gh.state.freeze(2, 3);
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        for (let i = 0; i < 3; i++) {
          yield* TestClock.adjust(MIN);
          yield* run.tick();
        }
        expect(run.merged()).toEqual([1, 2]);
        for (const n of [1, 2]) {
          expect((yield* run.kinds(n)).filter((k) => k === "enqueued")).toEqual(["enqueued"]);
        }
        // The trigger went on #1 once, as the stack was queued; never again.
        expect(run.gh.writes("addLabel")).toEqual([[1, TRIGGER]]);
      }),
    );
  });

  it.effect("aStackEjectionStandsThoughALayerIsClosedBeforeItsLabels", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [2]);
      }),
    );
    run.rebase.fail = "conflict";
    let closed = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        // The ejection's first write is refused, and #1 is closed before it is made again: the
        // ejection, recorded in its commit, stands for both layers.
        if (name === "addLabel" && args[2] === FAILED && !closed) {
          closed = true;
          run.gh.state.failNext.push("addLabel");
          run.gh.state.pr(1).state = "CLOSED";
          run.rebase.fail = undefined;
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* run.quiet();
        expect(closed).toBe(true);
        expect((yield* exits(run)).filter(([, o]) => o === "ejected")).toEqual([
          [1, "ejected"],
          [2, "ejected"],
        ]);
        expect(run.labels(2)).toEqual([FAILED]);
      }),
    );
  });

  // Layers that change while a stack waits: one stacked on top joins it, labeled by a tick.
  it.effect("aLayerStackedOnAWaitingStackJoinsIt", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [1, 2]);
        s.pr(1).isDraft = true;
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        const s = run.gh.state;
        s.addPr(3);
        const pr = s.pr(3);
        pr.labels = [];
        pr.baseRefName = "pr-2";
        pr.stack = Option.some({ number: 10, baseRefName: "main" });
        s.stacks.get(10)?.push(3);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.labels(3)).toEqual([TRIGGER]);
        expect(yield* run.kinds(3)).toEqual(["enqueued"]);
        expect(run.commentsOn(3).at(-1)).toMatch(/^On hold: #1 is not ready/);
        s.pr(1).isDraft = false;
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.merged()).toEqual([1, 2, 3]);
      }),
    );
  });

  it.effect("aLayerMergedOutsideLeavesTheWaitingStackAsMergedOutside", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [1, 2]);
        s.pr(2).isDraft = true;
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        const s = run.gh.state;
        s.pr(1).state = "MERGED";
        s.merged.push(1);
        s.mergeCommits.set(1, "ext-1");
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* exits(run)).toEqual([[1, "merged-outside"]]);
        expect((yield* run.lane()).map(([n]) => n)).toEqual([10]);
        s.pr(2).isDraft = false;
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.merged()).toEqual([1, 2]);
        expect(yield* exits(run)).toEqual([
          [1, "merged-outside"],
          [2, "merged"],
        ]);
      }),
    );
  });

  // A stack carries its `labeled` record in its entry: what the Rust stores, and nothing more.
  it.effect("aWaitingStacksEntryKeepsWhichLayersWereLabeled", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [2]);
        s.pr(1).isDraft = true;
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        // Labeled as GitHub shows it: the layer the queue labeled once GitHub shows its label.
        const first = Option.getOrThrow(yield* run.savedLane("main"));
        expect(first.entries.map((e) => [e.number, e.layers, e.labeled])).toEqual([
          [10, [1, 2], [2]],
        ]);
        yield* run.tick();
        const lane = Option.getOrThrow(yield* run.savedLane("main"));
        expect(lane.entries.map((e) => [e.number, e.layers, e.labeled])).toEqual([
          [10, [1, 2], [1, 2]],
        ]);
        expect(Option.isSome(yield* (yield* RepoStore).labelHead(1, "anything"))).toBe(false);
      }),
    );
  });

  // The fork stack the Rust's sync ejects is ejected by the next tick, which syncs the running
  // trunk's other entries from the read that writes their labels; the sync during the job does not.
  it.effect("aForkStackLabeledWhileAJobRunsIsEjectedByTheNextTick", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(5);
        s.checksOn.set("pr-5-r1", new Map([["ci", "Pending"]]));
      }),
    );
    run.at(MIN, (s) => {
      s.addStack(10, [1, 2], [1]);
      s.pr(2).isCrossRepository = true;
    });
    run.at(5 * MIN, (s) => {
      s.checksOn.set("pr-5-r1", new Map([["ci", "Passed"]]));
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 10 * MIN);
        expect(yield* exits(run)).toEqual([
          [1, "ejected"],
          [2, "ejected"],
          [5, "merged"],
        ]);
      }),
    );
  });

  it.effect("aStacksLayersLeaveWithTheirOwnTitles", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [2])));
    return against(
      run,
      Effect.gen(function* () {
        // The queue labels the stack's other layers; it starts once GitHub shows them.
        yield* run.tick();
        yield* run.tick();
        expect(yield* run.exits()).toEqual([
          [1, "merged", "PR 1"],
          [2, "merged", "PR 2"],
        ]);
      }),
    );
  });

  // A read that lists a merged layer still in its stack takes the stack in no lane.
  it.effect("aStackReadWithALayerTheQueueMergedIsNotLabeledOrQueued", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [2])));
    return against(
      run,
      Effect.gen(function* () {
        // The queue labels the stack's other layers; it starts once GitHub shows them.
        yield* run.tick();
        yield* run.tick();
        expect(run.merged()).toEqual([1, 2]);
        // A layer stacked on the merged ones, labeled; the stack's list lags behind the merge.
        const s = run.gh.state;
        s.addPr(3);
        s.pr(3).baseRefName = "pr-2";
        s.pr(3).stack = Option.some({ number: 10, baseRefName: "main" });
        s.stacks.get(10)?.push(3);
        s.staleStacks.set(10, [[1, 2, 3], 2]);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.gh.writes("addLabel")).toEqual([[1, TRIGGER]]);
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
      }),
    );
  });
});
