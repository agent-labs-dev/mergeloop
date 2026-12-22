// A stack's rules, one test each, named for the rule it holds.
import { describe, expect, it } from "@effect/vitest";
import { Loop, Pending } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { ENQUEUED, type Env, REPO, Run } from "./support/Run.ts";

const MIN = 60_000;
const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);
const exits = (run: Run) => Effect.map(run.exits(), (es) => es.map(([n, o]) => [n, o] as const));

/** Stacks #3 on top of stack 10, unlabeled, from `fork` or not. */
const stackOn = (s: Fake["state"], fork = false) => {
  s.addPr(3);
  const pr = s.pr(3);
  pr.labels = [];
  pr.baseRefName = "pr-2";
  pr.stack = Option.some({ number: 10, baseRefName: "main" });
  pr.isCrossRepository = fork;
  s.stacks.get(10)?.push(3);
};

/** Stack 10 of #1 and #2, both labeled, held on #1, a draft. */
const held = (s: Fake["state"]) => {
  s.addStack(10, [1, 2], [1, 2]);
  s.pr(1).isDraft = true;
};

describe("a stack's rules", () => {
  // a layer the snapshot listed labeled is not read again.
  it.effect("aStacksLabeledLayersAreTakenFromTheSnapshot", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [1, 2])));
    const reads: Array<unknown> = [];
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "pullRequest") reads.push(args[1]);
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* Loop.readRepo(REPO, new Pending("read", 0), false);
        expect(reads).toEqual([]);
      }),
    );
  });

  // a stack whose read lists no layer is no unit.
  it.effect("aStackReadWithNoOpenLayerIsNoUnit", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [1, 2]);
        // Each labeled layer reads its stack, as the Rust's `units` does: both reads lag.
        s.staleStacks.set(10, [[], 2]);
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        const read = Option.getOrThrow(yield* Loop.readRepo(REPO, new Pending("read", 0), false));
        expect(read.units).toEqual([]);
      }),
    );
  });

  // a stack labeled on every layer still loses a stale `failed`.
  it.effect("aWhollyLabeledStackWithAStaleFailedLabelLosesIt", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [1, 2]);
        s.pr(1).labels = [TRIGGER, FAILED];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        const p = new Pending("read", 0);
        yield* Loop.readRepo(REPO, p, true);
        expect(run.labels(1)).toEqual([TRIGGER]);
      }),
    );
  });

  // taking a stack out writes only to the layers still labeled.
  it.effect("aStackTakenOutLosesTheLabelOnlyFromTheLayersCarryingIt", () => {
    const run = Run.new(new Fake(held));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        run.gh.state.pr(2).labels = [];
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.gh.writes("removeLabel")).toEqual([[1, TRIGGER]]);
        expect(yield* run.lane()).toEqual([]);
      }),
    );
  });

  // labeling puts the trigger on every layer before any loses `failed`: stopped between the
  // two, the stack is wholly labeled, and the next tick finishes it.
  it.effect("aLabelingStoppedBeforeTheFailedLabelsComeOffLeavesEveryLayerLabeled", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [2]);
        for (const n of [1, 2]) s.pr(n).labels = [...s.pr(n).labels, FAILED];
      }),
    );
    let refused = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "removeLabel" && args[2] === FAILED && !refused) {
          refused = true;
          run.gh.state.failNext.push("removeLabel");
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(refused).toBe(true);
        for (const n of [1, 2]) expect(run.labels(n)).toContain(TRIGGER);
        expect(yield* run.lane()).toEqual([]);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.merged()).toEqual([1, 2]);
      }),
    );
  });

  // a rate limit inside a stack's labels waits for its time.
  it.effect("aRateLimitInAStacksLabelsWaitsForItsTime", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [2])));
    let limitedAt = -1;
    const calls: Array<number> = [];
    run.onCall = (_, name) =>
      Effect.map(now, (at) => {
        calls.push(at);
        if (name === "addLabel" && limitedAt < 0) {
          limitedAt = at;
          run.gh.state.rateLimitNext = Option.some(["addLabel", at + 10 * MIN]);
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => run.merged().length > 0, 500);
        const during = calls.filter((t) => t > limitedAt && t < limitedAt + 10 * MIN);
        expect(during).toEqual([]);
        expect(run.merged()).toEqual([1, 2]);
      }),
    );
  });

  // a layer leaving a waiting stack leaves with its own title.
  it.effect("aLayerLeavingAWaitingStackLeavesWithItsTitle", () => {
    const run = Run.new(new Fake(held));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        const s = run.gh.state;
        s.pr(2).state = "MERGED";
        s.merged.push(2);
        s.mergeCommits.set(2, "ext-2");
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* run.exits()).toEqual([[2, "merged-outside", "PR 2"]]);
      }),
    );
  });

  // a fork PR alone is not a fork stack: forks are not ported, and it is not ejected.
  it.effect("aForkPrAloneIsNotEjectedAsAForkStack", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.pr(1).isCrossRepository = true;
      }),
    ).withForksLabeled();
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tryTick();
        // It joins at its head and runs, as a fork PR does: no ejection, no failed label.
        expect((yield* run.exits()).filter(([, kind]) => kind === "ejected")).toEqual([]);
        expect(run.labels(1)).not.toContain(FAILED);
        expect(run.gh.state.comments.some(([, body]) => body.includes("from a fork"))).toBe(false);
      }),
    );
  });

  // the sync while a job runs keeps a queued stack that gained a fork layer, for the tick.
  it.effect("aQueuedStackThatGainsAForkLayerWhileAJobRunsIsEjectedNotDequeued", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(5);
        s.checksOn.set("pr-5-r1", new Map([["ci", "Pending"]]));
        held(s);
      }),
    );
    run.at(30_000, (s) => stackOn(s, true));
    run.at(10 * MIN, (s) => {
      s.checksOn.set("pr-5-r1", new Map([["ci", "Passed"]]));
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => run.merged().length > 0, 2_000);
        for (const n of [1, 2]) {
          expect((yield* exits(run)).filter(([m]) => m === n)).toEqual([[n, "ejected"]]);
        }
      }),
    );
  });

  // A fork layer's ejection comment is the last word on it.
  it.effect("aForkLayerAddedToAQueuedStackKeepsItsEjectionComment", () => {
    const run = Run.new(new Fake(held));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        stackOn(run.gh.state, true);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        for (const n of [1, 2, 3]) {
          expect(run.commentsOn(n).at(-1)).toMatch(/^Stacks with a PR from a fork/);
        }
      }),
    );
  });

  // a layer that leaves a stack and stays queued on its own is not told it left.
  it.effect("aLayerUnstackedThatStaysQueuedIsNotToldItLeft", () => {
    const run = Run.new(
      new Fake((s) => {
        held(s);
        s.pr(2).isDraft = true;
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        const s = run.gh.state;
        s.stacks.set(10, [1]);
        s.pr(2).stack = Option.none();
        s.pr(2).baseRefName = "main";
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.commentsOn(2).some((c) => c.startsWith("Left the queue"))).toBe(false);
      }),
    );
  });

  // a layer that leaves one stack for a fork stack keeps the fork stack's ejection comment.
  it.effect("aLayerMovedFromAStackToAForkStackKeepsItsEjectionComment", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2, 3], [1, 2, 3]);
        s.pr(1).isDraft = true;
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        const s = run.gh.state;
        // #3 moves to stack 20, on top of a fork PR.
        s.stacks.set(10, [1, 2]);
        s.addPr(4);
        s.pr(4).labels = [];
        s.pr(4).isCrossRepository = true;
        s.pr(4).stack = Option.some({ number: 20, baseRefName: "main" });
        s.pr(3).stack = Option.some({ number: 20, baseRefName: "main" });
        s.pr(3).baseRefName = "pr-4";
        s.stacks.set(20, [4, 3]);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.commentsOn(3).at(-1)).toMatch(/^Stacks with a PR from a fork/);
      }),
    );
  });

  // a layer joining a stack the billing gate holds is told what the gate says.
  it.effect("aLayerJoiningAStackTheGateHoldsIsToldWhatTheGateSays", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [1, 2])));
    run.billing = {
      gate: () =>
        Effect.succeedSome({ reason: { kind: "no_subscription" }, comment: "Subscribe to queue." }),
      queued: () => Effect.void,
      jobStarted: () => Effect.void,
      jobRefused: () => Effect.void,
      jobEnded: () => Effect.void,
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        stackOn(run.gh.state);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.commentsOn(3).at(-1)).toBe("Subscribe to queue.");
      }),
    );
  });

  // a layer joining a stack held to get ready is told it is getting ready.
  it.effect("aLayerJoiningAStackGettingReadyIsToldSo", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [1, 2])));
    run.prep = {
      read: () => Effect.succeed({ held: new Map(), marks: new Map() }),
      hold: () => Effect.succeedSome({ kind: "prep_rebasing" }),
      takesAgentWork: () => Effect.succeed(false),
      conflicted: () => Effect.void,
      beside: () => Effect.succeed(false),
    };
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        stackOn(run.gh.state);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.commentsOn(3).at(-1)).toBe(Loop.GETTING_READY);
      }),
    );
  });

  // a layer joining an active stack is not told it waits in its place.
  it.effect("aLayerJoiningAnActiveStackIsNotToldItWaits", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [1, 2])));
    run.gh.state.outage = 1;
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tryTick();
        expect(yield* run.lane()).toEqual([[10, "Active"]]);
        stackOn(run.gh.state);
        yield* TestClock.adjust(MIN);
        yield* run.tryTick();
        expect(run.commentsOn(3)).not.toContain(ENQUEUED);
      }),
    );
  });

  // a stack merged by a resumed merge's run leaves with its layers' titles.
  it.effect("aStackMergedByAResumedRunLeavesWithItsLayersTitles", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [2]);
        s.mergePending = 3;
        s.failNext = ["mergeStatus"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.quiet();
        expect(run.merged()).toEqual([1, 2]);
        expect(yield* run.exits()).toEqual([
          [1, "merged", "PR 1"],
          [2, "merged", "PR 2"],
        ]);
      }),
    );
  });

  // A queued stack whose fork-layer ejection GitHub refuses keeps its place for the next tick.
  it.effect("aQueuedStackWhoseForkLayerEjectionIsRefusedKeepsItsEntry", () => {
    const run = Run.new(new Fake(held));
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        stackOn(run.gh.state, true);
        run.gh.state.failNext = ["addLabel"];
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect((yield* run.lane()).map(([n]) => n)).toEqual([10]);
        expect(yield* exits(run)).toEqual([]);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        // #3 leaves twice, as the Rust's does.
        expect(yield* exits(run)).toEqual([
          [1, "ejected"],
          [2, "ejected"],
          [3, "ejected"],
          [3, "dequeued"],
        ]);
      }),
    );
  });

  // A running trunk's tick that lets more go than a sync's share goes on at once with the rest.
  it.effect("aRunningTrunksTickThatLetsManyGoLetsTheRestGoAtOnce", () => {
    const run = Run.new(
      new Fake((s) => {
        for (let n = 1; n <= 14; n++) s.addPr(n);
      }),
    );
    // #1's rebase takes half an hour: no sync of its own runs meanwhile.
    run.rebase.custom = (job) => ({
      result: run.rebase.rebase(job, "resolve"),
      after: job.number === 1 ? Duration.minutes(30) : Duration.zero,
    });
    run.at(2 * MIN, (s) => {
      for (let n = 2; n <= 14; n++) s.pr(n).labels = [];
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(now, (t) => t >= 5 * MIN),
          2_000,
        );
        const left = (yield* exits(run)).filter(([, o]) => o === "dequeued");
        expect(left).toHaveLength(13);
        const at = (yield* (yield* RepoStore).events(Option.none(), 1000))
          .filter((e) => e.kind === "dequeued")
          .map((e) => Date.parse(e.at));
        expect(new Set(at).size).toBe(1);
      }),
    );
  });
});

// A reordered running stack restarting is `stacksEdgeCases.test.ts`'s
// `aStackReorderedWhileRunningRestartsAndMergesInItsNewOrder`. Not tested, as nothing differs: a
// layer still queued elsewhere carries the label, of which `commentLeft` says nothing; a layer
// whose fork stack this sync ejected has its exit in this step, so `exitLeft` returns none of it.
