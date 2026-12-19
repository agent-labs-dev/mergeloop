// A rerun's row is in its lane only where the lane's entry of the unit it is judged with has its
// PR, as the lane's sync committed it: a stack's entry held for another lane, still leaving, or
// running keeps only some of the stack's layers. And the step after every pass waits on the lanes
// of its units, or on its own trunk, and is not run once GitHub's limit stopped the tick.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GitHubRateLimited } from "@mergeloop/github";
import { GettingReady } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

const NEVER_STARTED = "GitHub did not start the failed jobs again within 2 minutes";

const asks = (run: Run) => run.gh.log.filter(([n]) => n === "rerunFailedJobs");

const rerunRows = Effect.map(
  Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY)),
  (rows) => rows.filter((r) => r.id.includes("/rerun/")),
);

const later = (run: Run, d: Duration.Input) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(d);
    yield* run.tick();
  });

const releaseToo = (s: State) => {
  s.config = Option.some("version: 1\nbranches: [release]\n");
  s.addBranch("release");
  s.required = ["ci"];
  s.actions = true;
};

/** PR `n` into `base`, its `ci` failed. */
const failing = (s: State, n: number, base: string) => {
  s.addPr(pr(n));
  s.pr(pr(n)).baseRefName = base;
  s.checksOn.set(s.head(pr(n)), new Map([["ci", "Failed"]]));
};

/** Stack `n` of `layers` into `base`, each `ci` passed but the last's, failed. */
const stackFailingOnTop = (s: State, n: number, layers: Array<number>, base: string) => {
  s.addStack(pr(n), layers.map(pr), layers.map(pr));
  s.pr(pr(layers[0] ?? 0)).baseRefName = base;
  for (const l of layers) {
    s.pr(pr(l)).stack = Option.some({ number: pr(n), baseRefName: base });
    s.checksOn.set(s.head(pr(l)), new Map([["ci", "Passed"]]));
  }
  s.checksOn.set(s.head(pr(layers.at(-1) ?? 0)), new Map([["ci", "Failed"]]));
};

/** Stack `n` of PR `layer` into main, held by its review. */
const reviewHeldStack = (s: State, n: number, layer: number) => {
  s.addStack(pr(n), [pr(layer)], [pr(layer)]);
  s.pr(pr(layer)).reviewDecision = Option.some("REVIEW_REQUIRED");
  s.checksOn.set(s.head(pr(layer)), new Map([["ci", "Passed"]]));
};

/** `trunk`'s lane mid-merge of PR `n`, which GitHub settles `reads` reads later. */
const mergingOn = (run: Run, trunk: string, n: number, reads: number) =>
  Effect.gen(function* () {
    yield* seed(
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const lane = yield* store.loadLane(trunk);
        yield* store.saveLane(trunk, {
          ...lane,
          merging: Option.some({
            number: pr(n),
            prs: [pr(n)],
            top: pr(n),
            head: run.gh.state.head(pr(n)),
          }),
        });
      }),
    );
    run.gh.state.pr(pr(n)).reviewDecision = Option.some("APPROVED");
    run.gh.state.mergePending = reads;
  });

const layersOf = (trunk: string, n: number) =>
  Effect.map(
    Effect.flatMap(RepoStore, (s) => s.loadLane(trunk)),
    (lane) => lane.entries.find((e) => e.number === n)?.layers,
  );

const told = (run: Run, ...prs: Array<number>) =>
  Effect.forEach(prs, (n) => run.messages(n, "rerun-failed"));

describe("a rerun's PR in a stack another lane's entry keeps without it", () => {
  it.effect("held there for the lane its PR left: out of every lane, dropped silently", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.rerunNeverStarts = true;
        failing(s, 1, "release");
        reviewHeldStack(s, 20, 3);
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        const s = run.gh.state;
        // PR 1 to the bottom of main's stack 20: main keeps the entry, without PR 1.
        s.pr(pr(1)).baseRefName = "main";
        s.pr(pr(1)).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.pr(pr(3)).baseRefName = s.pr(pr(1)).headRefName;
        s.stacks.set(pr(20), [pr(1), pr(3)]);
        yield* later(run, "2 minutes");
        expect(yield* layersOf("main", 20)).toEqual([3]);
        expect(yield* run.laneInto("release")).toEqual(Option.none());
        expect(yield* rerunRows).toEqual([]);
        expect(yield* told(run, 1, 3)).toEqual([[], []]);
        expect((yield* run.flakes()).filter((f) => f.kind === "refused")).toEqual([]);
        s.pr(pr(3)).reviewDecision = Option.some("APPROVED");
        yield* later(run, "10 seconds");
        expect(run.rebase.fixes).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("its own lane not synced this tick: untouched there, not taken by the other", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.rerunNeverStarts = true;
        reviewHeldStack(s, 20, 2);
        stackFailingOnTop(s, 10, [4, 5], "release");
        s.addPr(pr(9));
        s.pr(pr(9)).baseRefName = "release";
        s.pr(pr(9)).reviewDecision = Option.some("REVIEW_REQUIRED");
        s.checksOn.set(s.head(pr(9)), new Map([["ci", "Passed"]]));
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(Option.getOrThrow(yield* run.laneInto("release"))).toEqual([10, 9]);
        expect(asks(run)).toHaveLength(1);
        yield* mergingOn(run, "release", 9, 2);
        // Main's stack 20 lists PR 5 mid-move: main keeps its entry, without PR 5.
        run.gh.state.stacks.set(pr(20), [pr(2), pr(5)]);
        yield* later(run, "2 minutes");
        expect(yield* layersOf("main", 20)).toEqual([2]);
        expect(yield* layersOf("release", 10)).toEqual([4, 5]);
        // Its row, asked for stack 10, as it was.
        expect((yield* rerunRows).map((r) => r.pr)).toEqual([10]);
        expect(yield* told(run, 2, 4, 5)).toEqual([[], [], []]);
      }),
      run.layer,
    );
  });

  it.effect("its stack's removal half done there: refused in the lane that has it", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.rerunNeverStarts = true;
        reviewHeldStack(s, 20, 3);
        stackFailingOnTop(s, 10, [4, 5], "release");
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(Option.getOrThrow(yield* run.laneInto("release"))).toEqual([10]);
        const s = run.gh.state;
        // PR 5 to the bottom of main's stack 20; release's stack 10 left, still listing it.
        s.pr(pr(5)).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.pr(pr(5)).baseRefName = "main";
        s.pr(pr(3)).baseRefName = s.pr(pr(5)).headRefName;
        s.stacks.set(pr(20), [pr(5), pr(3)]);
        s.addPr(pr(6));
        s.pr(pr(6)).labels = [];
        s.pr(pr(6)).baseRefName = s.pr(pr(5)).headRefName;
        s.pr(pr(6)).stack = Option.some({ number: pr(10), baseRefName: "release" });
        s.refusingLabelsOn.push(pr(6));
        s.stacks.set(pr(10), [pr(4), pr(5), pr(6)]);
        yield* later(run, "10 seconds");
        // PR 3's label off: stack 20's removal waits half done, its entry kept without PR 5.
        s.pr(pr(3)).labels = [];
        yield* later(run, "2 minutes");
        expect(yield* layersOf("main", 20)).toEqual([3]);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* told(run, 3, 4, 5)).toEqual([[], [NEVER_STARTED], [NEVER_STARTED]]);
      }),
      run.layer,
    );
  });

  it.effect("its entry still leaving there, a draft now: asks nothing", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        // Ten PRs ahead of stack 100 in main's lane, held by their reviews.
        for (let n = 2; n <= 11; n++) {
          s.addPr(pr(n));
          s.pr(pr(n)).reviewDecision = Option.some("REVIEW_REQUIRED");
          s.checksOn.set(s.head(pr(n)), new Map([["ci", "Passed"]]));
        }
        s.addStack(pr(100), [pr(30)], [pr(30)]);
        s.checksOn.set(s.head(pr(30)), new Map([["ci", "Failed"]]));
        s.rerunNeverStarts = true;
        failing(s, 1, "release");
      }),
    ).jobsBesideTheLane(true);
    // PR 1's ask fails: its row asks again while it may.
    let calls = 0;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "rerunFailedJobs" && ++calls === 2)
          run.gh.state.failNext.push("rerunFailedJobs");
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(2);
        const s = run.gh.state;
        // The ten unlabelled at once, and PR 30: stack 100's entry stays a tick, leaving. PR 1,
        // a draft, now its only layer.
        for (let n = 2; n <= 11; n++) s.pr(pr(n)).labels = [];
        s.pr(pr(30)).labels = [];
        s.pr(pr(1)).isDraft = true;
        s.pr(pr(1)).baseRefName = "main";
        s.pr(pr(1)).stack = Option.some({ number: pr(100), baseRefName: "main" });
        s.stacks.set(pr(100), [pr(1)]);
        yield* later(run, "10 seconds");
        expect(yield* layersOf("main", 100)).toEqual([30]);
        expect(asks(run)).toHaveLength(2);
        expect((yield* rerunRows).find((r) => r.pr === 1)?.id.endsWith("/failed")).toBe(true);
      }),
      run.layer,
    );
  });

  it.effect("its stack running there without it: out of every lane, dropped silently", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.rerunNeverStarts = true;
        s.addStack(pr(20), [pr(3)], [pr(3)]);
        s.checksOn.set(s.head(pr(3)), new Map([["ci", "Passed"]]));
        failing(s, 1, "release");
      }),
    ).jobsBesideTheLane(true);
    const started = new Set<string>();
    run.rebase.custom = (job) => {
      started.add(job.trunk);
      return { after: Duration.minutes(15), result: run.rebase.rebase(job, "resolve") };
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.map(rerunRows, (rows) => started.has("main") && rows.length > 0));
        expect(asks(run)).toHaveLength(1);
        const s = run.gh.state;
        // PR 1 joins main's running stack 20, which keeps its entry without PR 1.
        s.pr(pr(1)).baseRefName = s.pr(pr(3)).headRefName;
        s.pr(pr(1)).stack = Option.some({ number: pr(20), baseRefName: "main" });
        s.stacks.set(pr(20), [pr(3), pr(1)]);
        yield* later(run, "2 minutes");
        expect(yield* layersOf("main", 20)).toEqual([3]);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* told(run, 1, 3)).toEqual([[], []]);
      }),
      run.layer,
    );
  });
});

describe("a rerun's stack retargeted, its old lane keeping its entry a tick longer", () => {
  it.effect("judged out of its lane: the entry left behind is not of its trunk", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.rerunNeverStarts = true;
        // Ten PRs ahead in release's lane, held by their reviews; then stack 20 of PRs 30 and 31,
        // PR 31's `ci` failed.
        for (let n = 2; n <= 11; n++) {
          s.addPr(pr(n));
          s.pr(pr(n)).baseRefName = "release";
          s.pr(pr(n)).reviewDecision = Option.some("REVIEW_REQUIRED");
          s.checksOn.set(s.head(pr(n)), new Map([["ci", "Passed"]]));
        }
        stackFailingOnTop(s, 20, [30, 31], "release");
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        const s = run.gh.state;
        // The ten unlabelled, and stack 20 retargeted to main: release's sync lets go of ten, and
        // keeps stack 20's entry, with PR 31, a tick longer.
        for (let n = 2; n <= 11; n++) s.pr(pr(n)).labels = [];
        s.pr(pr(30)).baseRefName = "main";
        for (const n of [30, 31])
          s.pr(pr(n)).stack = Option.some({ number: pr(20), baseRefName: "main" });
        yield* later(run, "2 minutes");
        expect(yield* layersOf("release", 20)).toEqual([30, 31]);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* told(run, 30, 31)).toEqual([[], []]);
        expect((yield* run.flakes()).filter((f) => f.kind === "refused")).toEqual([]);
      }),
      run.layer,
    );
  });
});

describe("the step after every pass, on a row no lane holds", () => {
  it.effect("asked on a trunk whose lane is gone, its PR in no queue: dropped", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.rerunNeverStarts = true;
        failing(s, 1, "release");
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(Option.getOrThrow(yield* run.laneInto("release"))).toEqual([1]);
        run.gh.state.retarget(pr(1), "main");
        yield* later(run, "10 seconds");
        expect(yield* run.laneInto("release")).toEqual(Option.none());
        expect(yield* rerunRows).toHaveLength(1);
        run.gh.state.pr(pr(1)).labels = [];
        yield* later(run, "10 seconds");
        expect(yield* rerunRows).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("its PR in no queue, the lane it was asked on not synced: waits for it", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.rerunNeverStarts = true;
        failing(s, 1, "release");
        s.addPr(pr(9));
        s.pr(pr(9)).baseRefName = "release";
        s.pr(pr(9)).reviewDecision = Option.some("REVIEW_REQUIRED");
        s.checksOn.set(s.head(pr(9)), new Map([["ci", "Passed"]]));
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(Option.getOrThrow(yield* run.laneInto("release"))).toEqual([1, 9]);
        yield* mergingOn(run, "release", 9, 2);
        run.gh.state.pr(pr(1)).labels = [];
        yield* later(run, "10 seconds");
        expect(yield* rerunRows).toHaveLength(1);
        for (let i = 0; i < 4 && (yield* rerunRows).length > 0; i++)
          yield* later(run, "10 seconds");
        expect(run.merged()).toContain(9);
        expect(yield* rerunRows).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("its units on two lanes, one not synced: waits for both", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.rerunNeverStarts = true;
        failing(s, 1, "release");
        s.addPr(pr(9));
        s.pr(pr(9)).baseRefName = "release";
        s.pr(pr(9)).reviewDecision = Option.some("REVIEW_REQUIRED");
        s.checksOn.set(s.head(pr(9)), new Map([["ci", "Passed"]]));
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const s = run.gh.state;
        yield* mergingOn(run, "release", 9, 2);
        // PR 1 in stack 20 on release and stack 10 on main, each left, never in a lane.
        s.pr(pr(1)).stack = Option.some({ number: pr(20), baseRefName: "release" });
        for (const [n, below, stack, base] of [
          [5, 1, 20, "release"],
          [4, 3, 10, "main"],
        ] as const) {
          if (n === 4) {
            s.addPr(pr(3));
            s.pr(pr(3)).stack = Option.some({ number: pr(10), baseRefName: "main" });
          }
          s.addPr(pr(n));
          s.pr(pr(n)).labels = [];
          s.pr(pr(n)).baseRefName = s.pr(pr(below)).headRefName;
          s.pr(pr(n)).stack = Option.some({ number: pr(stack), baseRefName: base });
          s.refusingLabelsOn.push(pr(n));
        }
        s.stacks.set(pr(20), [pr(1), pr(5)]);
        s.stacks.set(pr(10), [pr(3), pr(1), pr(4)]);
        yield* later(run, "2 minutes");
        expect((yield* rerunRows).map((r) => r.pr)).toEqual([1]);
      }),
      run.layer,
    );
  });

  it.effect("having dropped a row, the tick runs again at once", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.rerunNeverStarts = true;
        failing(s, 1, "main");
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* rerunRows).toHaveLength(1);
        // Pushed to and read behind: no lane holds it, and its row ends for its new head.
        run.gh.state.push(pr(1), "pr-1-v1");
        run.gh.state.pr(pr(1)).stack = Option.some({ number: pr(20), baseRefName: "main" });
        run.gh.state.stacks.set(pr(20), []);
        yield* TestClock.adjust("10 seconds");
        const at = yield* Effect.clockWith((c) => c.currentTimeMillis);
        yield* run.tryTick();
        expect(yield* rerunRows).toEqual([]);
        expect(Option.getOrThrow(yield* (yield* QueueStore).nextWakeup)).toBe(at);
      }),
      run.layer,
    );
  });
});

describe("the step after every pass, GitHub's limit met by the tick", () => {
  /** PR 1's row on main; PR 2 on release, held by its review. */
  const twoTrunks = () =>
    Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.rerunNeverStarts = true;
        failing(s, 1, "main");
        s.addPr(pr(2));
        s.pr(pr(2)).baseRefName = "release";
        s.pr(pr(2)).reviewDecision = Option.some("REVIEW_REQUIRED");
        s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
      }),
    ).jobsBesideTheLane(true);

  /** PR 1 pushed to and read behind: no lane holds it, and its row needs no GitHub call. */
  const pushedBehind = (s: State) => {
    s.push(pr(1), "pr-1-v1");
    s.pr(pr(1)).stack = Option.some({ number: pr(20), baseRefName: "main" });
    s.stacks.set(pr(20), []);
  };

  it.effect("by a pass's own writes: not run, the limit's wait kept", () => {
    const run = twoTrunks();
    let limited = false;
    run.review = {
      hold: (_settings, _stacked, heads, trunk, step) =>
        Effect.sync(() => {
          if (limited && trunk === "release" && heads[0] !== undefined)
            step.afterCommit(
              [heads[0][0]],
              Effect.flatMap(
                Effect.clockWith((c) => c.currentTimeMillis),
                (now) =>
                  Effect.fail(new GitHubRateLimited({ until: DateTime.makeUnsafe(now + 60_000) })),
              ),
            );
          return Option.none();
        }),
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* rerunRows).toHaveLength(1);
        pushedBehind(run.gh.state);
        limited = true;
        yield* TestClock.adjust("10 seconds");
        const at = yield* Effect.clockWith((c) => c.currentTimeMillis);
        yield* run.tryTick();
        expect(yield* rerunRows).toHaveLength(1);
        expect(Option.getOrThrow(yield* (yield* QueueStore).nextWakeup)).toBeGreaterThanOrEqual(
          at + 60_000,
        );
      }),
      run.layer,
    );
  });

  it.effect("by a lane's sync: not run, the row worked once the limit lifts", () => {
    const run = twoTrunks();
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const s = run.gh.state;
        s.pr(pr(1)).labels = [];
        yield* TestClock.adjust("2 minutes");
        const at = yield* Effect.clockWith((c) => c.currentTimeMillis);
        s.rateLimitNext = Option.some(["branchSha", at + 30_000]);
        yield* run.tryTick();
        expect(yield* rerunRows).toHaveLength(1);
        yield* later(run, "31 seconds");
        expect(yield* rerunRows).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("by the jobs beside a lane: not run", () => {
    const run = twoTrunks();
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const s = run.gh.state;
        pushedBehind(s);
        // Release's pass beside its lane reads PR 2's head: GitHub's limit meets it there.
        s.checksOn.set(s.head(pr(2)), new Map([["ci", "Failed"]]));
        yield* TestClock.adjust("10 seconds");
        const at = yield* Effect.clockWith((c) => c.currentTimeMillis);
        s.rateLimitNext = Option.some(["failedJobs", at + 60_000]);
        yield* run.tryTick();
        // PR 1's row as it was; PR 2's, asked by release's pass, beside it.
        expect((yield* rerunRows).filter((r) => r.pr === 1)).toHaveLength(1);
      }),
      run.layer,
    );
  });
});
