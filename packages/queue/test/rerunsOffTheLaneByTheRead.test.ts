// A rerun's row ends only on facts of the tick's read (its PR in no queued unit, or a fork; its
// head moved) or at its deadline. Where its unit is in the lanes, as committed, decides only whether
// it may ask now, and whether its deadline is a refusal or a silent drop. A lane that keeps its PR
// out, or a trunk whose lane did not sync this tick, never ends it: no second ask on a head GitHub
// is still running, no refusal, no fix.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady, Loop, Pending, Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { REPO, Run, seed } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

const asks = (run: Run) => run.gh.log.filter(([n]) => n === "rerunFailedJobs");

const rerunRows = Effect.map(
  Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY)),
  (rows) => rows.filter((r) => r.id.includes("/rerun/")),
);

const stepBy = (run: Run, d: Duration.Input) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(d);
    yield* run.tick();
  });

/** PR 1's `ci` failed on an Actions run, on its head. */
const failedOn1 = (s: State) => {
  s.addPr(pr(1));
  s.required = ["ci"];
  s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
  s.actions = true;
};

const releaseToo = (s: State) => {
  s.config = Option.some("version: 1\nbranches: [release]\n");
  s.addBranch("release");
};

/** PR `n`, its `ci` passed, on `release`. */
const onRelease = (s: State, n: number) => {
  s.addPr(pr(n));
  s.pr(pr(n)).baseRefName = "release";
  s.checksOn.set(s.head(pr(n)), new Map([["ci", "Passed"]]));
};

/** PR 2 stacked onto PR 1, as stack 10 into `main`. */
const stackOnto1 = (s: State) => {
  s.pr(pr(2)).baseRefName = s.pr(pr(1)).headRefName;
  s.stacks.set(pr(10), [pr(1), pr(2)]);
  s.pr(pr(1)).stack = Option.some({ number: pr(10), baseRefName: "main" });
  s.pr(pr(2)).stack = Option.some({ number: pr(10), baseRefName: "main" });
};

/** `trunk`'s lane mid-merge of PR 3, as a merge a cut left to resume. */
const merging3 = (run: Run, trunk = "main") =>
  seed(
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const lane = yield* store.loadLane(trunk);
      yield* store.saveLane(trunk, {
        ...lane,
        merging: Option.some({
          number: pr(3),
          prs: [pr(3)],
          top: pr(3),
          head: run.gh.state.head(pr(3)),
        }),
      });
    }),
  );

/** One ask, GitHub never asked twice, no refusal, no fix. */
const askedOnce = (run: Run) =>
  Effect.gen(function* () {
    expect(asks(run)).toHaveLength(1);
    expect(run.gh.state.rerunsAlreadyRunning).toBe(0);
    expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
    expect(run.rebase.fixes).toEqual([]);
  });

describe("a rerun beside the lane ends by the read", () => {
  it.effect("kept while another lane keeps its new stack out, then held by it", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        failedOn1(s);
        s.rerunLag = 5;
        // PR 2 waits on release, held by its review.
        onRelease(s, 2);
        s.pr(pr(2)).reviewDecision = Option.some("REVIEW_REQUIRED");
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        expect(Option.getOrThrow(yield* run.laneInto("release"))).toEqual([2]);
        // PR 2 stacked onto PR 1: main keeps the stack out while release holds PR 2.
        const s = run.gh.state;
        stackOnto1(s);
        s.pr(pr(2)).reviewDecision = Option.some("APPROVED");
        yield* stepBy(run, "10 seconds");
        expect(yield* rerunRows).toHaveLength(1);
        for (let i = 0; i < 4; i++) yield* stepBy(run, "10 seconds");
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toContain(10);
        expect(yield* rerunRows).toHaveLength(1);
        yield* askedOnce(run);
      }),
      run.layer,
    );
  });

  it.effect("kept through a tick whose lane resumes a merge and syncs nothing", () => {
    const run = Run.new(
      new Fake((s) => {
        failedOn1(s);
        s.rerunLag = 5;
        s.addPr(pr(3));
        s.checksOn.set(s.head(pr(3)), new Map([["ci", "Passed"]]));
        s.pr(pr(3)).reviewDecision = Option.some("REVIEW_REQUIRED");
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        yield* merging3(run);
        const s = run.gh.state;
        s.pr(pr(3)).reviewDecision = Option.some("APPROVED");
        s.mergePending = 2;
        // PR 2 stacked onto PR 1 while main's lane is mid-merge: its tick syncs nothing.
        s.addPr(pr(2));
        s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
        stackOnto1(s);
        yield* stepBy(run, "10 seconds");
        expect(yield* rerunRows).toHaveLength(1);
        for (let i = 0; i < 4; i++) yield* stepBy(run, "10 seconds");
        expect(run.merged()).toContain(3);
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toContain(10);
        expect(yield* rerunRows).toHaveLength(1);
        yield* askedOnce(run);
      }),
      run.layer,
    );
  });

  it.effect("kept when its new trunk's lane resumes a merge as release lets its PR go", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        failedOn1(s);
        s.pr(pr(1)).baseRefName = "release";
        s.rerunLag = 5;
        s.addPr(pr(3));
        s.checksOn.set(s.head(pr(3)), new Map([["ci", "Passed"]]));
        s.pr(pr(3)).reviewDecision = Option.some("REVIEW_REQUIRED");
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        // Retargeted to main: release lets PR 1 go, main has not taken it in.
        run.gh.state.retarget(pr(1), "main");
        yield* stepBy(run, "10 seconds");
        expect(yield* rerunRows).toHaveLength(1);
        // Main mid-merge: its tick syncs nothing, and PR 1 is in no lane.
        yield* merging3(run);
        run.gh.state.pr(pr(3)).reviewDecision = Option.some("APPROVED");
        run.gh.state.mergePending = 2;
        yield* stepBy(run, "10 seconds");
        expect(yield* rerunRows).toHaveLength(1);
        for (let i = 0; i < 4; i++) yield* stepBy(run, "10 seconds");
        expect(run.merged()).toContain(3);
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toContain(1);
        expect(yield* rerunRows).toHaveLength(1);
        yield* askedOnce(run);
      }),
      run.layer,
    );
  });

  it.effect("never asked while billing's gate held: dropped unasked when it lifts late", () => {
    let hold = false;
    const run = Run.new(
      new Fake((s) => {
        failedOn1(s);
        s.flaky = true;
      }),
    ).jobsBesideTheLane(true);
    run.billing = {
      gate: () =>
        Effect.succeed(
          hold
            ? Option.some({ reason: { kind: "no_subscription" } as const, comment: "None." })
            : Option.none(),
        ),
      queued: () => Effect.void,
      jobStarted: () => Effect.void,
      jobEnded: () => Effect.void,
      jobRefused: () => Effect.void,
    };
    return Effect.provide(
      Effect.gen(function* () {
        // GitHub's limit at the failed-jobs read, before the ask: the row is recorded, unasked.
        const at = yield* Effect.clockWith((c) => c.currentTimeMillis);
        run.gh.state.rateLimitNext = Option.some(["failedJobs", at + 10_000]);
        yield* run.tryTick();
        expect(asks(run)).toEqual([]);
        expect(yield* rerunRows).toHaveLength(1);
        hold = true;
        yield* stepBy(run, "1 minute");
        expect(asks(run)).toEqual([]);
        expect(yield* rerunRows).toHaveLength(1);
        // The gate lifts just before the deadline's tick: never asked, so dropped unasked.
        hold = false;
        yield* stepBy(run, "1 minute");
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
        for (let i = 0; i < 6 && !run.merged().includes(1); i++) yield* stepBy(run, "10 seconds");
        expect(run.merged()).toEqual([1]);
        expect(asks(run)).toHaveLength(1);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
        expect(run.rebase.fixes).toEqual([]);
      }),
      run.layer,
    );
  });
});

/**
 * PR 1 on main; PRs 2 and 3 on release, held by their reviews. `hold` keeps PR 2 in release's
 * lane: release resumes a merge of PR 3 that GitHub leaves pending that many times, and syncs
 * nothing meanwhile. Once PR 2 is stacked onto PR 1, main keeps the stack out until then.
 */
const keptOut = (more: (s: State) => void) => {
  const run = Run.new(
    new Fake((s) => {
      releaseToo(s);
      failedOn1(s);
      for (const n of [2, 3]) {
        onRelease(s, n);
        s.pr(pr(n)).reviewDecision = Option.some("REVIEW_REQUIRED");
      }
      more(s);
    }),
  ).jobsBesideTheLane(true);
  const hold = (times: number) =>
    Effect.gen(function* () {
      yield* merging3(run, "release");
      run.gh.state.pr(pr(3)).reviewDecision = Option.some("APPROVED");
      run.gh.state.mergePending = times;
      stackOnto1(run.gh.state);
      run.gh.state.pr(pr(2)).reviewDecision = Option.some("APPROVED");
    });
  return [run, hold] as const;
};

describe("a rerun beside the lane, at its deadline out of its lane", () => {
  it.effect("answered: dropped silently, nothing recorded, no fix", () => {
    const [run, hold] = keptOut((s) => {
      s.rerunNeverStarts = true;
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* rerunRows)[0]?.id.endsWith("/answered")).toBe(true);
        yield* hold(30);
        yield* stepBy(run, "1 minute");
        expect(yield* rerunRows).toHaveLength(1);
        expect(Option.getOrThrow(yield* run.laneInto("main"))).not.toContain(10);
        yield* stepBy(run, "1 minute");
        expect(yield* rerunRows).toEqual([]);
        expect(yield* run.kinds(pr(1))).not.toContain("rerun-failed");
        expect(yield* run.flakes()).toEqual([]);
        expect(asks(run)).toHaveLength(1);
        expect(run.rebase.fixes).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("asked and failed: dropped silently, nothing recorded, no fix", () => {
    const [run, hold] = keptOut((s) => {
      s.failNext = ["rerunFailedJobs"];
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        expect((yield* rerunRows)[0]?.id.endsWith("/failed")).toBe(true);
        yield* hold(30);
        yield* stepBy(run, "1 minute");
        expect(yield* rerunRows).toHaveLength(1);
        yield* stepBy(run, "1 minute");
        expect(yield* rerunRows).toEqual([]);
        expect(yield* run.kinds(pr(1))).not.toContain("rerun-failed");
        expect(yield* run.flakes()).toEqual([]);
        expect(asks(run)).toHaveLength(1);
        expect(run.rebase.fixes).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect(
    "answered, dropped silently, then in its lane while GitHub still runs the jobs: no second ask",
    () => {
      const [run, hold] = keptOut((s) => {
        // GitHub ran the jobs again, and they keep running: its checks read pending from then.
        s.rerunPending = true;
        s.rerunLag = 2;
      });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(asks(run)).toHaveLength(1);
          yield* hold(3);
          yield* stepBy(run, "1 minute");
          expect(yield* rerunRows).toHaveLength(1);
          // Its deadline, GitHub still listing the runs: out of its lane, given up silently.
          yield* stepBy(run, "1 minute");
          expect(yield* rerunRows).toEqual([]);
          expect(yield* run.kinds(pr(1))).not.toContain("rerun-failed");
          expect(yield* run.flakes()).toEqual([]);
          yield* stepBy(run, "1 minute");
          // Release lets PR 2 go: main takes the stack in, PR 1 on the same head.
          for (let i = 0; i < 4; i++) yield* stepBy(run, "1 minute");
          expect(Option.getOrThrow(yield* run.laneInto("main"))).toContain(10);
          expect(run.gh.state.head(pr(1))).toBe("pr-1-v0");
          yield* askedOnce(run);
        }),
        run.layer,
      );
    },
  );
});

describe("a rerun beside the lane, by what the read and the lane say of its PR", () => {
  it.effect("answered, its PR a fork now: dropped at once, its checks not read", () => {
    const run = Run.new(
      new Fake((s) => {
        failedOn1(s);
        s.rerunNeverStarts = true;
      }),
    ).jobsBesideTheLane(true);
    let reads = 0;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "checks" && args[1] === "pr-1-v0") reads += 1;
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* rerunRows)[0]?.id.endsWith("/answered")).toBe(true);
        run.gh.state.pr(pr(1)).isCrossRepository = true;
        reads = 0;
        yield* stepBy(run, "1 minute");
        expect(yield* rerunRows).toEqual([]);
        expect(reads).toBe(0);
        yield* stepBy(run, "2 minutes");
        expect(asks(run)).toHaveLength(1);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
        expect(run.rebase.fixes).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("its check passed on its own meanwhile: merges, asked nothing more", () => {
    const run = Run.new(
      new Fake((s) => {
        failedOn1(s);
        s.failNext = ["rerunFailedJobs"];
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        expect(yield* rerunRows).toHaveLength(1);
        // Its check passed on its own (run again by hand).
        const s = run.gh.state;
        s.checksOn.set(s.head(pr(1)), new Map([["ci", "Passed"]]));
        for (let i = 0; i < 6 && !run.merged().includes(1); i++) yield* stepBy(run, "10 seconds");
        expect(run.merged()).toEqual([1]);
        expect(asks(run)).toHaveLength(1);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
        expect(run.rebase.fixes).toEqual([]);
      }),
      run.layer,
    );
  });
});

describe("a rerun beside the lane, by a read that is behind or failed", () => {
  it.effect(
    "its PR stacked, the stack's listing not showing it yet: kept, asks nothing, then held by the stack",
    () => {
      const run = Run.new(
        new Fake((s) => {
          failedOn1(s);
          s.rerunLag = 5;
          // Stack 10 of PR 2 alone, held by its review.
          s.addStack(pr(10), [pr(2)], [pr(2)]);
          s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
          s.pr(pr(2)).reviewDecision = Option.some("REVIEW_REQUIRED");
        }),
      ).jobsBesideTheLane(true);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(asks(run)).toHaveLength(1);
          expect(yield* rerunRows).toHaveLength(1);
          // PR 1 stacked onto PR 2; the stack's listing shows it one read later.
          const s = run.gh.state;
          s.pr(pr(1)).baseRefName = s.pr(pr(2)).headRefName;
          s.pr(pr(1)).stack = Option.some({ number: pr(10), baseRefName: "main" });
          s.pr(pr(2)).reviewDecision = Option.some("APPROVED");
          s.stacks.set(pr(10), [pr(2), pr(1)]);
          s.staleStacks.set(pr(10), [[pr(2)], 1]);
          yield* stepBy(run, "10 seconds");
          expect(yield* rerunRows).toHaveLength(1);
          expect(asks(run)).toHaveLength(1);
          for (let i = 0; i < 3; i++) yield* stepBy(run, "10 seconds");
          expect(Option.getOrThrow(yield* run.laneInto("main"))).toContain(10);
          expect(yield* rerunRows).toHaveLength(1);
          yield* askedOnce(run);
          expect(yield* run.flakes()).toEqual([]);
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "its stack left by the read on a trunk with no lane yet: worked there, given up at its deadline",
    () => {
      const run = Run.new(
        new Fake((s) => {
          releaseToo(s);
          failedOn1(s);
          s.rerunNeverStarts = true;
        }),
      ).jobsBesideTheLane(true);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect((yield* rerunRows)[0]?.id.endsWith("/answered")).toBe(true);
          // Stack 10 of PRs 1 and 2 into release; PR 2's stale failed label will not come off, so
          // the read leaves the stack for a later tick.
          const s = run.gh.state;
          s.addPr(pr(2));
          s.pr(pr(1)).baseRefName = "release";
          s.pr(pr(2)).baseRefName = s.pr(pr(1)).headRefName;
          s.pr(pr(2)).labels = [...s.pr(pr(2)).labels, "mergeloop:failed"];
          s.refusingLabelsOn.push(pr(2));
          s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
          s.stacks.set(pr(10), [pr(1), pr(2)]);
          s.pr(pr(1)).stack = Option.some({ number: pr(10), baseRefName: "release" });
          s.pr(pr(2)).stack = Option.some({ number: pr(10), baseRefName: "release" });
          yield* stepBy(run, "1 minute");
          expect(yield* rerunRows).toHaveLength(1);
          yield* stepBy(run, "1 minute");
          expect(yield* rerunRows).toEqual([]);
          expect(yield* run.kinds(pr(1))).not.toContain("rerun-failed");
          expect(yield* run.flakes()).toEqual([]);
          expect(asks(run)).toHaveLength(1);
          expect(run.rebase.fixes).toEqual([]);
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "its new stack into a trunk with no lane yet, never listed: worked there, given up at its deadline",
    () => {
      const run = Run.new(
        new Fake((s) => {
          releaseToo(s);
          failedOn1(s);
          s.rerunNeverStarts = true;
        }),
      ).jobsBesideTheLane(true);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect((yield* rerunRows)[0]?.id.endsWith("/answered")).toBe(true);
          // PR 1 into release as stack 10, whose listing shows no layer for as long as the test runs.
          const s = run.gh.state;
          s.pr(pr(1)).baseRefName = "release";
          s.pr(pr(1)).stack = Option.some({ number: pr(10), baseRefName: "release" });
          s.stacks.set(pr(10), [pr(1)]);
          s.staleStacks.set(pr(10), [[], 100]);
          yield* stepBy(run, "1 minute");
          expect(yield* rerunRows).toHaveLength(1);
          yield* stepBy(run, "1 minute");
          expect(yield* rerunRows).toEqual([]);
          expect(yield* run.kinds(pr(1))).not.toContain("rerun-failed");
          expect((yield* run.flakes()).filter((f) => f.kind === "refused")).toEqual([]);
          expect(asks(run)).toHaveLength(1);
          expect(run.rebase.fixes).toEqual([]);
        }),
        run.layer,
      );
    },
  );

  it.effect("its branch read failing: kept, asks nothing", () => {
    const run = Run.new(
      new Fake((s) => {
        failedOn1(s);
        s.rerunNeverStarts = true;
      }),
    ).jobsBesideTheLane(true);
    let failing = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (failing && name === "branchSha" && args[1] === run.gh.state.pr(pr(1)).headRefName)
          run.gh.state.failNext.push("branchSha");
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* rerunRows)[0]?.id.endsWith("/answered")).toBe(true);
        failing = true;
        yield* stepBy(run, "1 minute");
        expect(yield* rerunRows).toHaveLength(1);
        expect(asks(run)).toHaveLength(1);
        expect(yield* run.kinds(pr(1))).not.toContain("rerun-failed");
        expect((yield* run.flakes()).filter((f) => f.kind === "refused")).toEqual([]);
        expect(run.rebase.fixes).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("answered, its checks read failing: kept, asks nothing", () => {
    const run = Run.new(
      new Fake((s) => {
        failedOn1(s);
        s.rerunNeverStarts = true;
      }),
    ).jobsBesideTheLane(true);
    let failing = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (failing && name === "checks" && args[1] === "pr-1-v0")
          run.gh.state.failNext.push("checks");
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* rerunRows)[0]?.id.endsWith("/answered")).toBe(true);
        failing = true;
        yield* stepBy(run, "1 minute");
        expect(yield* rerunRows).toHaveLength(1);
        expect(asks(run)).toHaveLength(1);
        expect(yield* run.kinds(pr(1))).not.toContain("rerun-failed");
        expect((yield* run.flakes()).filter((f) => f.kind === "refused")).toEqual([]);
        expect(run.rebase.fixes).toEqual([]);
      }),
      run.layer,
    );
  });
});

/**
 * Ten PRs in `main`'s lane, held by their reviews, ahead of PR 11, whose `ci` failed; stack 100 of
 * PR 12 alone, held by its review.
 */
const tenAheadOf11 = (s: State) => {
  s.required = ["ci"];
  s.actions = true;
  for (let n = 1; n <= 10; n++) {
    s.addPr(pr(n));
    s.pr(pr(n)).reviewDecision = Option.some("REVIEW_REQUIRED");
    s.checksOn.set(s.head(pr(n)), new Map([["ci", "Passed"]]));
  }
  s.addPr(pr(11));
  s.checksOn.set(s.head(pr(11)), new Map([["ci", "Failed"]]));
  s.addStack(pr(100), [pr(12)], [pr(12)]);
  s.pr(pr(12)).reviewDecision = Option.some("REVIEW_REQUIRED");
  s.checksOn.set(s.head(pr(12)), new Map([["ci", "Passed"]]));
};

/**
 * The ten unlabelled at once, more than a tick dequeues, so PR 11's own entry stays in the lane
 * for a tick; PR 11 stacked onto PR 12, the stack's listing showing it `lag` reads later.
 */
const tenLeaveAs11Stacks = (s: State, lag: number) => {
  for (let n = 1; n <= 10; n++) s.pr(pr(n)).labels = [];
  s.pr(pr(11)).baseRefName = s.pr(pr(12)).headRefName;
  s.pr(pr(11)).stack = Option.some({ number: pr(100), baseRefName: "main" });
  s.stacks.set(pr(100), [pr(12), pr(11)]);
  s.staleStacks.set(pr(100), [[pr(12)], lag]);
};

/** PR 1's `ci` failed; PR 2 on its own; stack 20 of PR 3 alone, held by its review. */
const oneTwoAndStack20 = (s: State, two: "Pending" | "Passed") => {
  failedOn1(s);
  s.addPr(pr(2));
  s.checksOn.set(s.head(pr(2)), new Map([["ci", two]]));
  if (two === "Passed") s.pr(pr(2)).reviewDecision = Option.some("REVIEW_REQUIRED");
  s.addStack(pr(20), [pr(3)], [pr(3)]);
  s.pr(pr(3)).reviewDecision = Option.some("REVIEW_REQUIRED");
  s.checksOn.set(s.head(pr(3)), new Map([["ci", "Passed"]]));
};

/**
 * PR 2 made stack 1, the number of PR 1; PR 1 stacked onto PR 3, stack 20's listing showing it
 * `lag` reads later.
 */
const stack1As1Stacks = (s: State, lag: number) => {
  s.pr(pr(2)).stack = Option.some({ number: pr(1), baseRefName: "main" });
  s.stacks.set(pr(1), [pr(2)]);
  s.pr(pr(1)).baseRefName = s.pr(pr(3)).headRefName;
  s.pr(pr(1)).stack = Option.some({ number: pr(20), baseRefName: "main" });
  s.stacks.set(pr(20), [pr(3), pr(1)]);
  s.staleStacks.set(pr(20), [[pr(3)], lag]);
};

describe("a rerun beside the lane, its stack's listing behind it, an entry of its number in the lane", () => {
  it.effect("its own entry still in the lane, its ask failed: asks nothing", () => {
    const run = Run.new(
      new Fake((s) => {
        tenAheadOf11(s);
        s.failNext = ["rerunFailedJobs"];
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        expect((yield* rerunRows)[0]?.id.endsWith("/failed")).toBe(true);
        tenLeaveAs11Stacks(run.gh.state, 1);
        run.gh.state.pr(pr(11)).isDraft = true;
        yield* stepBy(run, "10 seconds");
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toContain(11);
        expect(asks(run)).toHaveLength(1);
        expect((yield* rerunRows)[0]?.id.endsWith("/failed")).toBe(true);
      }),
      run.layer,
    );
  });

  it.effect(
    "its own entry still in the lane at its deadline, its ask failed: dropped silently",
    () => {
      const run = Run.new(
        new Fake((s) => {
          tenAheadOf11(s);
          s.failNext = ["rerunFailedJobs"];
        }),
      ).jobsBesideTheLane(true);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect((yield* rerunRows)[0]?.id.endsWith("/failed")).toBe(true);
          tenLeaveAs11Stacks(run.gh.state, 1);
          yield* stepBy(run, "2 minutes");
          expect(Option.getOrThrow(yield* run.laneInto("main"))).toContain(11);
          expect(yield* rerunRows).toEqual([]);
          expect(asks(run)).toHaveLength(1);
          expect(yield* run.kinds(pr(11))).not.toContain("rerun-failed");
          expect((yield* run.flakes()).filter((f) => f.kind === "refused")).toEqual([]);
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "its own entry still in the lane at its deadline, answered: dropped silently, no fix",
    () => {
      const run = Run.new(
        new Fake((s) => {
          tenAheadOf11(s);
          s.rerunLag = 5;
        }),
      ).jobsBesideTheLane(true);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(asks(run)).toHaveLength(1);
          expect((yield* rerunRows)[0]?.id.endsWith("/answered")).toBe(true);
          tenLeaveAs11Stacks(run.gh.state, 1);
          yield* stepBy(run, "2 minutes");
          expect(Option.getOrThrow(yield* run.laneInto("main"))).toContain(11);
          expect(yield* rerunRows).toEqual([]);
          expect(yield* run.kinds(pr(11))).not.toContain("rerun-failed");
          expect((yield* run.flakes()).filter((f) => f.kind === "refused")).toEqual([]);
          run.gh.state.pr(pr(12)).reviewDecision = Option.some("APPROVED");
          for (let i = 0; i < 4; i++) yield* stepBy(run, "10 seconds");
          expect(run.rebase.fixes).toEqual([]);
        }),
        run.layer,
      );
    },
  );

  it.effect("a stack of its number held for its checks, its ask failed: asks nothing", () => {
    const run = Run.new(
      new Fake((s) => {
        oneTwoAndStack20(s, "Pending");
        s.failNext = ["rerunFailedJobs"];
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        expect((yield* rerunRows)[0]?.id.endsWith("/failed")).toBe(true);
        stack1As1Stacks(run.gh.state, 1);
        run.gh.state.pr(pr(1)).isDraft = true;
        yield* stepBy(run, "10 seconds");
        expect(asks(run)).toHaveLength(1);
        expect((yield* rerunRows)[0]?.id.endsWith("/failed")).toBe(true);
      }),
      run.layer,
    );
  });

  it.effect(
    "a stack of its number in the lane at its deadline, answered: dropped silently, no fix",
    () => {
      const run = Run.new(
        new Fake((s) => {
          oneTwoAndStack20(s, "Passed");
          s.rerunNeverStarts = true;
        }),
      ).jobsBesideTheLane(true);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(asks(run)).toHaveLength(1);
          expect((yield* rerunRows)[0]?.id.endsWith("/answered")).toBe(true);
          stack1As1Stacks(run.gh.state, 10);
          yield* stepBy(run, "2 minutes");
          expect(Option.getOrThrow(yield* run.laneInto("main"))).toContain(1);
          expect(yield* rerunRows).toEqual([]);
          expect(yield* run.kinds(pr(1))).not.toContain("rerun-failed");
          expect((yield* run.flakes()).filter((f) => f.kind === "refused")).toEqual([]);
          expect(run.rebase.fixes).toEqual([]);
        }),
        run.layer,
      );
    },
  );
});

/**
 * PR 1, its `ci` failed, in stack 20 over PR 3, held by its review; stack 10 of PR 2 alone, held by
 * its review.
 */
const oneIn20Beside10 = (s: State) => {
  s.required = ["ci"];
  s.actions = true;
  s.addStack(pr(20), [pr(3), pr(1)], [pr(3), pr(1)]);
  s.checksOn.set(s.head(pr(3)), new Map([["ci", "Passed"]]));
  s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
  s.pr(pr(3)).reviewDecision = Option.some("REVIEW_REQUIRED");
  s.addStack(pr(10), [pr(2)], [pr(2)]);
  s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
  s.pr(pr(2)).reviewDecision = Option.some("REVIEW_REQUIRED");
};

/** PR 1 moved onto PR 2 into stack 10: both listings show it, PR 1's own read still says 20. */
const movedTo10ListingsAhead = (s: State) => {
  s.pr(pr(1)).baseRefName = s.pr(pr(2)).headRefName;
  s.pr(pr(2)).reviewDecision = Option.some("APPROVED");
  s.stacks.set(pr(10), [pr(2), pr(1)]);
  s.stacks.set(pr(20), [pr(3)]);
};

/**
 * PR 1, its `ci` failed, over PR 2 in stack 10; stack 20 of PR 3 alone, held by its review. Then
 * PR 4, unlabelled, stacked onto PR 1, its label write refused, so the read leaves stack 10; and
 * PR 1's own read says stack 20, whose listing does not show it.
 */
const tenLeftAs1ReadsIn20 = (s: State) => {
  s.addPr(pr(4));
  s.pr(pr(4)).labels = [];
  s.pr(pr(4)).baseRefName = s.pr(pr(1)).headRefName;
  s.pr(pr(4)).stack = Option.some({ number: pr(10), baseRefName: "main" });
  s.stacks.set(pr(10), [pr(2), pr(1), pr(4)]);
  s.refusingLabelsOn.push(pr(4));
  s.pr(pr(1)).stack = Option.some({ number: pr(20), baseRefName: "main" });
};
const oneOver2In10Beside20 = (s: State) => {
  s.required = ["ci"];
  s.actions = true;
  s.addStack(pr(10), [pr(2), pr(1)], [pr(2), pr(1)]);
  s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
  s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
  s.addStack(pr(20), [pr(3)], [pr(3)]);
  s.checksOn.set(s.head(pr(3)), new Map([["ci", "Passed"]]));
  s.pr(pr(3)).reviewDecision = Option.some("REVIEW_REQUIRED");
};

const NEVER_STARTED = "GitHub did not start the failed jobs again within 2 minutes";

describe("a rerun beside the lane, its PR's own read behind the stacks' listings", () => {
  it.effect("in its new stack, held for its checks, its ask failed: asks in its lane", () => {
    const run = Run.new(
      new Fake((s) => {
        oneIn20Beside10(s);
        s.failNext = ["rerunFailedJobs"];
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        expect((yield* rerunRows)[0]?.id.endsWith("/failed")).toBe(true);
        movedTo10ListingsAhead(run.gh.state);
        yield* stepBy(run, "10 seconds");
        expect(yield* run.lane()).toContainEqual([10, 'Held(PrepChecks { waiting: ["ci"] })']);
        expect(asks(run)).toHaveLength(2);
        expect((yield* rerunRows)[0]?.id.endsWith("/answered")).toBe(true);
      }),
      run.layer,
    );
  });

  it.effect("in its new stack at its deadline, answered: refused, and not asked again", () => {
    const run = Run.new(
      new Fake((s) => {
        oneIn20Beside10(s);
        s.rerunNeverStarts = true;
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* rerunRows)[0]?.id.endsWith("/answered")).toBe(true);
        movedTo10ListingsAhead(run.gh.state);
        yield* stepBy(run, "2 minutes");
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toContain(10);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([NEVER_STARTED]);
        expect((yield* run.flakes()).filter((f) => f.kind === "refused")).toHaveLength(1);
        // Its own read catches up: the head refused is not asked again.
        run.gh.state.pr(pr(1)).stack = Option.some({ number: pr(10), baseRefName: "main" });
        yield* stepBy(run, "10 seconds");
        expect(asks(run)).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect("its stack left by the read, in its lane at its deadline, answered: refused", () => {
    const run = Run.new(
      new Fake((s) => {
        oneOver2In10Beside20(s);
        s.rerunNeverStarts = true;
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        tenLeftAs1ReadsIn20(run.gh.state);
        yield* stepBy(run, "2 minutes");
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toContain(10);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([NEVER_STARTED]);
        expect((yield* run.flakes()).filter((f) => f.kind === "refused")).toHaveLength(1);
      }),
      run.layer,
    );
  });
});

/** How many of the read's units taken in, left and behind have `n` as a layer. */
const placesOf = (read: Loop.RepoRead, n: number) =>
  [read.units, read.leftUnits, read.behind].map(
    (us) => us.filter((u) => u.layers.some((l) => l.number === n)).length,
  );

describe("the read's units taken in, left and behind", () => {
  it.effect("have each labelled PR where the read puts it; one behind is in no other", () =>
    Effect.gen(function* () {
      // Each labelled PR's units: [taken in, left, behind].
      const cases: ReadonlyArray<
        readonly [
          string,
          (s: State) => void,
          ((s: State) => void) | undefined,
          Record<number, readonly [number, number, number]>,
        ]
      > = [
        [
          "a stack's listing behind its PR",
          (s) => {
            failedOn1(s);
            s.addStack(pr(10), [pr(2)], [pr(2)]);
            s.pr(pr(2)).reviewDecision = Option.some("REVIEW_REQUIRED");
          },
          (s) => {
            s.pr(pr(1)).baseRefName = s.pr(pr(2)).headRefName;
            s.pr(pr(1)).stack = Option.some({ number: pr(10), baseRefName: "main" });
            s.stacks.set(pr(10), [pr(2), pr(1)]);
            s.staleStacks.set(pr(10), [[pr(2)], 5]);
          },
          { 1: [0, 0, 1], 2: [1, 0, 0] },
        ],
        [
          "a PR's own read behind the listings",
          oneIn20Beside10,
          movedTo10ListingsAhead,
          { 1: [1, 0, 0], 2: [1, 0, 0], 3: [1, 0, 0] },
        ],
        [
          "its stack left, its own read behind",
          oneOver2In10Beside20,
          tenLeftAs1ReadsIn20,
          { 1: [0, 1, 0], 2: [0, 1, 0], 3: [1, 0, 0] },
        ],
        [
          "a stack numbered as the PR, the PR behind",
          (s) => oneTwoAndStack20(s, "Pending"),
          (s) => stack1As1Stacks(s, 5),
          { 1: [0, 0, 1], 2: [1, 0, 0], 3: [1, 0, 0] },
        ],
        [
          // Taken in and left at once: a left stack's listing newer than the PR's own read.
          "a lone PR a left stack's listing shows",
          (s) => {
            failedOn1(s);
            s.addPr(pr(2));
            s.pr(pr(2)).stack = Option.some({ number: pr(10), baseRefName: "main" });
            s.addPr(pr(4));
            s.pr(pr(4)).labels = [];
            s.pr(pr(4)).baseRefName = s.pr(pr(2)).headRefName;
            s.pr(pr(4)).stack = Option.some({ number: pr(10), baseRefName: "main" });
            s.stacks.set(pr(10), [pr(2), pr(4)]);
            s.refusingLabelsOn.push(pr(4));
          },
          (s) => {
            s.stacks.set(pr(10), [pr(2), pr(1), pr(4)]);
            s.refusingLabelsOn.push(pr(4));
          },
          { 1: [1, 1, 0], 2: [0, 1, 0] },
        ],
      ];
      for (const [name, start, then, places] of cases) {
        const run = Run.new(new Fake(start)).jobsBesideTheLane(true);
        yield* Effect.provide(
          Effect.gen(function* () {
            yield* run.tick();
            then?.(run.gh.state);
            const read = Option.getOrThrow(
              yield* Loop.readRepo(REPO, new Pending("read", 0), true),
            );
            for (const [n, at] of Object.entries(places)) {
              expect(run.gh.state.pr(pr(Number(n))).labels, `${name}: PR ${n}`).toContain(TRIGGER);
              expect(placesOf(read, Number(n)), `${name}: PR ${n}`).toEqual(at);
            }
          }),
          run.layer,
        );
      }
    }),
  );
});

describe("a rerun beside the lane, its unit in the lane but not getting ready", () => {
  it.effect("its PR a draft now: asks nothing", () => {
    const run = Run.new(
      new Fake((s) => {
        failedOn1(s);
        s.failNext = ["rerunFailedJobs"];
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        expect((yield* rerunRows)[0]?.id.endsWith("/failed")).toBe(true);
        run.gh.state.pr(pr(1)).isDraft = true;
        yield* stepBy(run, "30 seconds");
        expect(yield* run.lane()).toEqual([[1, "Held(Draft)"]]);
        expect(yield* rerunRows).toHaveLength(1);
        expect(asks(run)).toHaveLength(1);
        expect(run.gh.state.reran).toEqual([]);
        expect(yield* run.kinds(pr(1))).not.toContain("rerun-failed");
        expect(run.rebase.fixes).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("its PR stacked onto a stack whose job runs: asks nothing", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1)], [pr(1)]);
        s.required = ["ci"];
        s.checksOn.set(s.head(pr(1)), new Map([["ci", "Passed"]]));
        s.addPr(pr(2));
        s.checksOn.set(s.head(pr(2)), new Map([["ci", "Failed"]]));
        s.actions = true;
        s.failNext = ["rerunFailedJobs"];
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        const queue = yield* Queue;
        yield* seed(Effect.flatMap(QueueStore, (q) => q.arm("tick", 0)));
        // The lane's job is held back: stack 10 stays active, its job running.
        yield* queue.step(["lane:main"]);
        expect(yield* run.lane()).toEqual([
          [10, "Active"],
          [2, 'Held(PrepChecks { waiting: ["ci"] })'],
        ]);
        expect(asks(run)).toHaveLength(1);
        expect(yield* rerunRows).toHaveLength(1);
        const s = run.gh.state;
        s.pr(pr(2)).baseRefName = s.pr(pr(1)).headRefName;
        s.stacks.set(pr(10), [pr(1), pr(2)]);
        s.pr(pr(2)).stack = Option.some({ number: pr(10), baseRefName: "main" });
        yield* TestClock.adjust("30 seconds");
        yield* seed(Effect.flatMap(QueueStore, (q) => q.arm("tick", 30_000)));
        yield* queue.step(["lane:main"]);
        expect(yield* run.lane()).toEqual([[10, "Active"]]);
        expect(yield* rerunRows).toHaveLength(1);
        expect(asks(run)).toHaveLength(1);
        expect(run.gh.state.reran).toEqual([]);
        expect(yield* run.kinds(pr(2))).not.toContain("rerun-failed");
        expect(run.rebase.fixes).toEqual([]);
      }),
      run.layer,
    );
  });
});

describe("a rerun's row, of its failing layer's PR", () => {
  it.effect("two layers' rows of one stack in the same millisecond: both kept", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.required = ["ci"];
        s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
        s.checksOn.set(s.head(pr(2)), new Map([["ci", "Failed"]]));
        s.actions = true;
        s.rerunLag = 5;
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* rerunRows).toHaveLength(1);
        // PR 1 leaves the stack, and the next tick runs in the same millisecond.
        const s = run.gh.state;
        s.pr(pr(1)).stack = Option.none();
        s.stacks.set(pr(10), [pr(2)]);
        s.pr(pr(2)).baseRefName = "main";
        yield* run.tick();
        expect(asks(run)).toHaveLength(2);
        const heads = (yield* rerunRows).map(
          (r) => (r.spec as { readonly rerun: { readonly head: string } }).rerun.head,
        );
        expect(heads.sort()).toEqual(["pr-1-v0", "pr-2-v0"]);
      }),
      run.layer,
    );
  });
});
