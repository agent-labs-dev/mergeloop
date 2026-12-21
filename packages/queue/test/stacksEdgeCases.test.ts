import { describe, expect, it } from "@effect/vitest";
import { Loop, Pending, Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, intentsStoredBefore, REPO, Run, seed } from "./support/Run.ts";

const MIN = 60_000;
const now = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);
const exits = (run: Run) => Effect.map(run.exits(), (es) => es.map(([n, o]) => [n, o] as const));

// A stack's edge cases, each as what must hold; those marked as the Rust's are its ways, kept.
describe("a stack's edge cases", () => {
  // A waiting/restarted stack at the head of its lane whose labelLayers write is refused
  // stays `Waiting` in `lane` via `read.left`, is omitted from `read.units`, and crashes `tickLane`
  // with `QueueFailed("the lane's next entry is not on GitHub")`, rolling back the whole trunk!
  it.effect("aWaitingStackWhoseLabelIsRefusedIsSetAsideAndTheTrunkGoesOn", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [1, 2]);
        s.required = ["ci"];
        s.checksOn.set("pr-2-r1", new Map([["ci", "Pending"]]));
      }),
    );
    // While Stack 10 runs, #3 is stacked on top -> job restarts -> entry 10 is now `Waiting`!
    run.gh.andThen(() => {});
    run.gh.andThen((s) => {
      s.addPr(3);
      const pr = s.pr(3);
      pr.labels = [];
      pr.baseRefName = "pr-2";
      pr.stack = Option.some({ number: 10, baseRefName: "main" });
      s.stacks.get(10)?.push(3);
      s.checksOn.delete("pr-2-r1");
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.lane()).toEqual([[10, "Waiting"]]);
        // Also queue PR #4 behind Stack 10; GitHub refuses addLabel on #3 once.
        run.gh.state.addPr(4);
        run.gh.state.failNext = ["addLabel"];
        yield* TestClock.adjust(MIN);
        // The stack is left for the next tick; the trunk syncs, and #4 goes on.
        expect(yield* run.tick()).toBe("job");
        expect(run.merged()).toEqual([4]);
        expect(yield* run.lane()).toEqual([[10, "Waiting"]]);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.merged()).toEqual([4, 1, 2, 3]);
      }),
    );
  });

  // A waiting stack at the front of its lane has a layer unlabeled by a person; GitHub
  // refuses removing trigger from the other layer -> crashes tickLane with QueueFailed and blocks PR #4!
  it.effect("aWaitingStackWhoseRemovalIsRefusedIsSetAsideAndTheTrunkGoesOn", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addStack(10, [2, 3], [2, 3]);
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        // Tick 1 merges #1 and leaves Stack 10 Waiting at the front of `main`.
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
        expect(yield* run.lane()).toEqual([[10, "Waiting"]]);
        // Person takes trigger off #3; GitHub refuses removeLabel(2, trigger); #4 also wants to merge.
        run.gh.state.pr(3).labels = [];
        run.gh.state.addPr(4);
        run.gh.state.failNext = ["removeLabel"];
        yield* TestClock.adjust(MIN);
        expect(yield* run.tick()).toBe("job");
        expect(run.merged()).toEqual([1, 4]);
        expect(yield* run.lane()).toEqual([[10, "Waiting"]]);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* run.lane()).toEqual([]);
        expect(run.labels(2)).toEqual([]);
        expect(run.gh.writes("addLabel")).toEqual([]);
      }),
    );
  });

  // An `Active` stack whose run was deleted by `laneFailed` (within JOB_ERRORS_FOR) has
  // a refused label write on the next tick -> `Lane.active` picks it, `us.find` returns undefined
  // -> crashes `tickLane` with `QueueFailed`!
  it.effect("anActiveStackWhoseRemovalIsRefusedIsSetAsideWithoutFailingItsTrunk", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [1, 2])));
    run.gh.state.outage = 1; // fail the first pullRequest in laneStep -> laneFailed deletes run, keeps Active!
    return against(
      run,
      Effect.gen(function* () {
        const first = yield* run.tryTick();
        expect(Result.isFailure(first)).toBe(true);
        expect(yield* run.lane()).toEqual([[10, "Active"]]);
        // Before next tick, person removes trigger from #2 and GitHub refuses removeLabel(1, trigger):
        run.gh.state.pr(2).labels = [];
        run.gh.state.failNext = ["removeLabel"];
        yield* TestClock.adjust(MIN);
        expect(Result.isSuccess(yield* run.tryTick())).toBe(true);
        expect(yield* run.lane()).toEqual([[10, "Active"]]);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* run.lane()).toEqual([]);
        expect(run.labels(1)).toEqual([]);
      }),
    );
  });

  // `tickStep` strips `trigger` from a waiting stack in a running trunk via `labelLayers`,
  // then skips syncing that trunk (`q.run(trunk)` is Some), leaving the stale `labeled: [2, 3]`
  // entry in the lane. If the user re-queues by adding `trigger` to one layer before
  // `syncWhileRunning` runs (e.g. during another PR's rebase!), the next `TICK` strips it back off!
  it.effect("aPersonsRelabelWhileAnotherJobRunsIsKept", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addStack(10, [2, 3], [2, 3]);
      }),
    );
    // PR #1's sandbox rebase takes 10 minutes (syncWhileRunning never runs during Rebasing!).
    run.rebase.custom = (job) => ({
      result: run.rebase.rebase(job, "resolve"),
      after: job.number === 1 ? Duration.minutes(10) : Duration.zero,
    });
    // At t=1m (while #1 is rebasing): user removes trigger from #3 to cancel Stack 10.
    run.at(1 * MIN, (s) => {
      s.pr(3).labels = [];
    });
    // At t=2m30s (after t=2m TICK stripped #2, while #1 is still rebasing):
    // Both #2 and #3 have NO trigger label on GitHub. User changes mind and re-labels #3!
    let labelsBeforeReadd: Array<Array<string>> = [];
    run.at(2.5 * MIN, (s) => {
      labelsBeforeReadd = [[...s.pr(2).labels], [...s.pr(3).labels]];
      s.pr(3).labels = [TRIGGER];
      return Effect.flatMap(Queue, (q) => q.wake);
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.quiet();
        // Before re-add, BOTH layers had no trigger on GitHub:
        expect(labelsBeforeReadd).toEqual([[], []]);
        // The person's label is theirs: the stack is queued again, and merges after #1.
        expect(run.merged()).toEqual([1, 2, 3]);
      }),
    );
  });

  // Merge memory at Loop.ts:504-506 drops a stack unit instead of leaving it in `left`
  // when `stackLayers` lags after an outside merge -> falsely dequeues remaining open layers!
  it.effect("aQueuedStackALaggingReadListsWithAMergedLayerKeepsItsPlace", () => {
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
        expect(yield* run.lane()).toEqual([[10, "Held(Layer { number: 2, hold: Draft })"]]);
        // #1 merges outside -> Tick 2 records #1 merged-outside + rememberMerged(1, now + 1d).
        const s = run.gh.state;
        s.pr(1).state = "MERGED";
        s.merged.push(1);
        s.mergeCommits.set(1, "ext-1");
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* exits(run)).toEqual([[1, "merged-outside"]]);
        expect(yield* run.lane()).toEqual([[10, "Held(Layer { number: 2, hold: Draft })"]]);
        // Tick 3: stackLayers(10) lags once and returns [1, 2]!
        s.staleStacks.set(10, [[1, 2], 1]);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        // The queued stack stays as it was until the read catches up.
        expect(yield* run.lane()).toEqual([[10, "Held(Layer { number: 2, hold: Draft })"]]);
        expect(yield* exits(run)).toEqual([[1, "merged-outside"]]);
        expect(run.labels(2)).toEqual([TRIGGER]);
      }),
    );
  });

  // Fork stack `eject` in `syncLane` does not catch `LabelsRefused` -> fails the whole
  // trunk and blocks PR #3 on `main`!
  it.effect("aForkStackWhoseEjectionIsRefusedHoldsNoOtherPr", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(3);
        s.addStack(10, [1, 2], [1]);
        s.pr(2).isCrossRepository = true;
        s.failNext = ["addLabel"];
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        expect(Result.isSuccess(yield* run.tryTick())).toBe(true);
        expect(run.merged()).toEqual([3]);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* exits(run)).toEqual([
          [3, "merged"],
          [1, "ejected"],
          [2, "ejected"],
        ]);
      }),
    );
  });

  // Fork stack `[1 (labeled), 2 (fork, unlabeled)]`: `eject` calls redundant
  // `removeLabel(2, TRIGGER)`. If that fails 502 after `removeLabel(1, TRIGGER)` succeeded,
  // `tickLane` rolls back `p`, and next tick sees no trigger anywhere -> BOTH layers permanently
  // orphaned with `[FAILED]`, ZERO exits, ZERO comments!
  it.effect("aForkStackEjectionTakesTheTriggerOnlyOffTheLayerCarryingIt", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [1]);
        s.pr(2).isCrossRepository = true;
      }),
    );
    let failedOnce = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        // Fail the redundant removeLabel on unlabeled layer #2 once!
        if (name === "removeLabel" && args[1] === 2 && !failedOnce) {
          failedOnce = true;
          run.gh.state.failNext.push("removeLabel");
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.settle();
        // The trigger comes off only the layer that carries it: #2 is never asked.
        expect(failedOnce).toBe(false);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.labels(2)).toEqual([FAILED]);
        expect(yield* exits(run)).toEqual([
          [1, "ejected"],
          [2, "ejected"],
        ]);
        for (const n of [1, 2])
          expect(run.commentsOn(n).at(-1)).toMatch(/^Stacks with a PR from a fork/);
      }),
    );
  });

  // A stack ejection refused half-way is still that ejection, and with its retry mark kept is
  // queued again on a green push.
  it.effect("aHalfEjectedStackIsQueuedAgainOnAGreenPush", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.addStack(10, [1, 2], [2]);
        s.required = ["ci"];
        s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
      }),
    );
    let removals = 0;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "removeLabel" && ++removals === 2) run.gh.state.failNext.push("removeLabel");
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.quiet();
        expect(yield* exits(run)).toEqual([
          [1, "ejected"],
          [2, "ejected"],
        ]);
        expect(run.labels(1)).toEqual([FAILED]);
        expect(run.labels(2)).toEqual([FAILED]);
        const store = yield* RepoStore;
        expect(yield* store.labelHead(1, `retry-checks:${FAILED}`)).toEqual(Option.some("pr-1-r1"));
        expect(yield* store.labelHead(2, `retry-checks:${FAILED}`)).toEqual(Option.some("pr-2-r1"));

        // Author fixes #1 and pushes a green commit (leaving #2 at old head with FAILED):
        run.gh.state.push(1, "pr-1-v2");
        run.gh.state.checksOn.set("pr-1-v2", new Map([["ci", "Passed"]]));
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.merged()).toEqual([1, 2]);
        expect(run.labels(1)).toEqual([]);
        expect(run.labels(2)).toEqual([]);
        expect(yield* run.kinds(1)).toContain("requeued");
      }),
    );
  });

  // The branch rules an upper layer's re-queue reads: its stack's target's. Differs from the Rust
  // on purpose, which read those of the layer beneath, a branch with no rules of its own.
  it.effect("aRequeueOfAnUpperLayerReadsTheRulesOfItsStacksTarget", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], []);
        s.pr(1).labels = [FAILED];
        s.pr(2).labels = [FAILED];
        s.push(2, "pr-2-v2");
      }),
    );
    const branchRulesArgs: Array<string> = [];
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "branchRules") branchRulesArgs.push(String(args[1]));
      });
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* seed(store.setLabelHead(1, `retry-checks:${FAILED}`, "pr-1-v0"));
        yield* seed(store.setLabelHead(2, `retry-checks:${FAILED}`, "pr-2-v0"));
        const p = new Pending("read", yield* now);
        yield* Loop.readRepo(REPO, p, true);
        expect(branchRulesArgs).toEqual(["main"]);
      }),
    );
  });

  // Resumed merge where ONLY prefix #1 landed and #2 stayed open!
  it.effect("aResumedMergeThatLandedOnlyTheLowerLayerSaysItMergedOutside", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [2])));
    return against(
      run,
      Effect.gen(function* () {
        // Cut short while merging (neither merged yet by fake)
        run.gh.state.mergeHangs = Option.some("pending");
        expect(yield* run.tick()).toBe("cut");
        // Drop the in-flight run to simulate restart reaching `resumeMerge`, with #1 merged and #2 open!
        const q = yield* QueueStore;
        yield* seed(q.deleteRun("main"));
        const s = run.gh.state;
        s.pr(1).state = "MERGED";
        s.merged.push(1);
        s.mergeCommits.set(1, "partial-1");
        s.trunk = "partial-1";
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        // #1 was NOT recorded as `merged` by resumeMerge; syncLane recorded `merged-outside` and
        // left `mergeloop` permanently on #1!
        expect(yield* exits(run)).toEqual([
          [1, "merged-outside"],
          [2, "merged"],
        ]);
        expect(run.labels(1)).toEqual([TRIGGER]);
        expect(run.labels(2)).toEqual([]);
        expect(run.commentsOn(1).at(-1)).toBe("Merged outside MergeLoop as partial-1.");
        // #2 WAS rebased onto the new trunk (containing #1) before merging!
        expect(run.rebase.rebases).toBe(2);
        expect(run.merged()).toEqual([1, 2]);
      }),
    );
  });

  // Resumed merge where #2 (top) landed and #1 stayed open (e.g. removed from stack).
  it.effect("aResumedMergeThatLandedOnlyTheTopRecordsOnlyTheTop", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [2])));
    return against(
      run,
      Effect.gen(function* () {
        run.gh.state.mergeHangs = Option.some("pending");
        expect(yield* run.tick()).toBe("cut");
        const q = yield* QueueStore;
        yield* seed(q.deleteRun("main"));
        const s = run.gh.state;
        s.pr(2).state = "MERGED";
        s.merged.push(2);
        s.mergeCommits.set(2, "merge-2");
        s.trunk = "merge-2";
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        // #2 got merged + cleaned up; #1 was NOT given a bogus merged exit and queued next tick.
        expect(yield* exits(run)).toEqual([[2, "merged"]]);
        expect(run.labels(2)).toEqual([]);
        expect(run.labels(1)).toEqual([TRIGGER]);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(yield* exits(run)).toEqual([
          [2, "merged"],
          [1, "merged"],
        ]);
      }),
    );
  });

  // `mergeAsk` rejected after GitHub partially merged #1 and left #2 open!
  it.effect("aMergeRefusedAfterItsFirstLayerLandedQueuesTheRestAgain", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [2])));
    let injected = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "merge" && !injected) {
          injected = true;
          const s = run.gh.state;
          // Simulate GitHub merging #1 and rejecting #2!
          s.pr(1).state = "MERGED";
          s.merged.push(1);
          s.mergeCommits.set(1, "partial-1");
          s.trunk = "partial-1";
          s.rejectsOnce = [2];
        }
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.drain();
        // TS's finish re-read saw #1 MERGED -> `case "left"` instead of ejecting merged #1!
        expect(yield* exits(run)).toEqual([
          [1, "merged-outside"],
          [2, "dequeued"],
          [2, "merged"],
        ]);
        expect(run.labels(1)).toEqual([TRIGGER]);
        expect(run.labels(2)).toEqual([]);
        expect(run.merged()).toEqual([1, 2]);
      }),
    );
  });

  // As the Rust's, for a merge intent stored before a stack's kept its layers' heads: the heads a
  // resumed stack merge checks. The fake's merge takes the stack as it is (`linearStacks` off), as
  // the layer pushed here is not one its top holds.
  it.effect("aResumedMergeChecksOnlyTheTopsHead", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [2])));
    run.repoStore = intentsStoredBefore;
    return against(
      run,
      Effect.gen(function* () {
        run.gh.state.mergeHangs = Option.some("pending");
        expect(yield* run.tick()).toBe("cut");
        const q = yield* QueueStore;
        yield* seed(q.deleteRun("main"));
        // Push an untested commit to lower layer #1 (no required checks -> FakeGitHub merges it!)
        run.gh.state.push(1, "pr-1-untested");
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.gh.writes("merge").length).toBe(2);
        expect(run.merged()).toEqual([1, 2]);
        expect(run.rebase.rebases).toBe(1);
      }),
    );
  });

  // As the Rust's: a stack half labeled, then the label off the layer a person labeled, is
  // labeled again whole, its entry never having saved which layers were labeled.
  it.effect("aHalfLabeledStackWhoseFirstLabelComesOffIsLabeledAgain", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2, 3], [3])));
    let adds = 0;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "addLabel" && ++adds === 2) run.gh.state.failNext.push("addLabel");
      });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        // #1 got TRIGGER, #2 failed, #3 still has TRIGGER; stack not in lane.
        expect(run.labels(1)).toEqual([TRIGGER]);
        expect(run.labels(2)).toEqual([]);
        expect(run.labels(3)).toEqual([TRIGGER]);
        expect(yield* run.lane()).toEqual([]);
        // Person removes TRIGGER from #3 (the only PR they labeled):
        run.gh.state.pr(3).labels = [];
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        // As the Rust's: #1 still had TRIGGER with queued = [], so stack is re-labeled and merged!
        expect(run.merged()).toEqual([1, 2, 3]);
      }),
    );
  });

  // Reordered [1, 2] -> [2, 1] while waiting.
  it.effect("aStackReorderedWhileWaitingMergesInItsNewOrder", () => {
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
        // Reorder stack to [2, 1] (2 at bottom, 1 at top) and un-draft #1:
        s.stacks.set(10, [2, 1]);
        s.pr(2).baseRefName = "main";
        s.pr(1).baseRefName = "pr-2";
        s.pr(1).isDraft = false;
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        // Merged in order [2, 1], via top PR #1!
        expect(run.merged()).toEqual([2, 1]);
        expect(run.gh.writes("merge")[0]?.[0]).toBe(1);
        expect(yield* exits(run)).toEqual([
          [2, "merged"],
          [1, "merged"],
        ]);
      }),
    );
  });

  // Reorder [1, 2] -> [2, 1] while running -> restarts via reshaped and merges [2, 1].
  it.effect("aStackReorderedWhileRunningRestartsAndMergesInItsNewOrder", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [1, 2]);
        s.required = ["ci"];
        s.checksOn.set("pr-2-r1", new Map([["ci", "Pending"]]));
      }),
    );
    run.gh.andThen(() => {});
    run.gh.andThen((s) => {
      s.stacks.set(10, [2, 1]);
      s.pr(2).baseRefName = "main";
      s.pr(1).baseRefName = "pr-2";
      s.checksOn.delete("pr-2-r1");
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([]);
        expect((yield* run.kinds(1)).at(-1)).toBe("restarted");
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.merged()).toEqual([2, 1]);
        expect(run.gh.writes("merge")[0]?.[0]).toBe(1);
      }),
    );
  });

  // Retarget while waiting (main -> release) moves cleanly in one tick!
  it.effect("aStackRetargetedWhileWaitingMovesToItsNewTrunk", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addBranch("release");
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addStack(10, [1, 2], [1, 2]);
        s.pr(1).isDraft = true;
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.laneInto("main")).toEqual(Option.some([10]));
        const s = run.gh.state;
        s.pr(1).baseRefName = "release";
        s.pr(1).stack = Option.some({ number: 10, baseRefName: "release" });
        s.pr(2).stack = Option.some({ number: 10, baseRefName: "release" });
        s.pr(1).isDraft = false;
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect(run.merged()).toEqual([1, 2]);
        expect(s.branches.get("release")).toBe("merge-2");
        expect(s.trunk).toBe("trunk-0");
      }),
    );
  });

  // As the Rust's: a layer unstacked while it keeps its label leaves the stack's entry as
  // dequeued after it joined on its own, so its merge records no merged exit.
  it.effect("anUnstackedLayerKeepingItsLabelMergesWithNoMergedExit", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [1, 2]);
        s.pr(1).isDraft = true;
        s.pr(2).isDraft = true;
      }),
    );
    return against(
      run,
      Effect.gen(function* () {
        yield* run.tick();
        const s = run.gh.state;
        // Unstack #2 into a standalone PR into main, keeping TRIGGER:
        s.stacks.set(10, [1]);
        s.pr(2).stack = Option.none();
        s.pr(2).baseRefName = "main";
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        // Now un-draft both and drain!
        s.pr(1).isDraft = false;
        s.pr(2).isDraft = false;
        yield* TestClock.adjust(MIN);
        yield* run.drain();
        expect(run.merged().sort()).toEqual([1, 2]);
        // As the Rust's: #2's `merged` exit was suppressed by `hasLeft(2) === true`!
        expect((yield* exits(run)).filter(([n]) => n === 2)).toEqual([[2, "dequeued"]]);
      }),
    );
  });

  // Through several ticks: a job runs long; the person takes the stack out, puts it back, takes
  // it out and puts it back again. Each tick's sync records what its read wrote.
  it.effect("aPersonsLabelsAreTheirsThroughSeveralTicksOfAnotherJob", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addStack(10, [2, 3], [2, 3]);
      }),
    );
    run.rebase.custom = (job) => ({
      result: run.rebase.rebase(job, "resolve"),
      after: job.number === 1 ? Duration.minutes(10) : Duration.zero,
    });
    const wake = () => Effect.flatMap(Queue, (q) => q.wake);
    run.at(1 * MIN, (s) => {
      s.pr(3).labels = [];
    });
    run.at(3 * MIN, (s) => {
      s.pr(3).labels = [TRIGGER];
      return wake();
    });
    run.at(5 * MIN, (s) => {
      s.pr(2).labels = [];
    });
    run.at(7 * MIN, (s) => {
      s.pr(2).labels = [TRIGGER];
      return wake();
    });
    return against(
      run,
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.quiet();
        expect(run.merged()).toEqual([1, 2, 3]);
        // The queue took the trigger off a layer twice, each after a person took it off the
        // other, and off each layer as it merged: never off a label a person had just put back.
        const removals = run.gh.writes("removeLabel").filter(([, l]) => l === TRIGGER);
        expect(removals.map(([n]) => n)).toEqual([2, 3, 1, 2, 3]);
      }),
    );
  });

  // As the Rust's: a fork layer stacked on a queued stack leaves twice in its history.
  it.effect("aForkLayerAddedToAQueuedStackHasTwoExits", () => {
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
        s.pr(3).labels = [];
        s.pr(3).baseRefName = "pr-2";
        s.pr(3).stack = Option.some({ number: 10, baseRefName: "main" });
        s.pr(3).isCrossRepository = true;
        s.stacks.get(10)?.push(3);
        yield* TestClock.adjust(MIN);
        yield* run.tick();
        expect((yield* exits(run)).filter(([n]) => n === 3)).toEqual([
          [3, "ejected"],
          [3, "dequeued"],
        ]);
      }),
    );
  });
});
