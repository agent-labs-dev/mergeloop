// The edges of a unit held for another lane: an entry stored active that no run holds is held as
// any other, a hold of the author's own is told once and its end once whatever passed between,
// a label taken off the held stack's layer touches no PR of the other lane's stack, and a lane
// that synced first never takes a PR another lane's held entry still holds.
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

/** Each trunk's first rebase slow, by `minutes`; later ones at once. */
const slowFirst = (run: Run, minutes: Record<string, number>) => {
  const seen = new Set<string>();
  run.rebase.maxRebases = 30;
  run.rebase.custom = (job) => {
    const after = seen.has(job.trunk) ? 0 : (minutes[job.trunk] ?? 0);
    seen.add(job.trunk);
    return { after: Duration.minutes(after), result: run.rebase.rebase(job, "resolve") };
  };
  return seen;
};

const ticks = (run: Run, n: number, done: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < n && !done(); i++) {
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tick();
    }
  });

const releaseToo = (s: State, branches = "[release]") => {
  s.config = Option.some(`version: 1\nbranches: ${branches}\n`);
  s.addBranch("release");
  s.required = ["ci"];
  s.checks.set("ci", "Passed");
};

/** Stack 10 of PRs 1 and 2 into release; stack 20 of PR 3 into main. */
const twoStacks = (s: State) => {
  releaseToo(s);
  s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
  s.pr(1).baseRefName = "release";
  for (const n of [1, 2]) s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "release" });
  s.addStack(pr(20), [pr(3)], [pr(3)]);
};

/** PR 1 leaves stack 10 for the bottom of stack 20. */
const oneJoins20 = (s: State) => {
  s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "main" });
  s.pr(1).baseRefName = "main";
  s.stacks.set(pr(10), [pr(2)]);
  s.stacks.set(pr(20), [pr(1), pr(3)]);
  s.pr(3).baseRefName = s.pr(1).headRefName;
};

const HELD_ON_1 = 'Held(OtherQueue { trunk: "release", number: 1 })';

/** Each PR in one lane's stored entries at most. */
const onePrOneLane = Effect.gen(function* () {
  const seen = new Map<number, string>();
  for (const row of yield* Effect.flatMap(RepoStore, (s) => s.lanes)) {
    for (const n of row.lane.entries.flatMap((e) => Lane.prs(e))) {
      expect(seen.get(n), `#${n} in ${seen.get(n)} and ${row.trunk}`).toBeUndefined();
      seen.set(n, row.trunk);
    }
  }
});

const onHoldComments = (run: Run, n: number) =>
  run.commentsOn(pr(n)).filter((c) => c.startsWith("On hold:"));

describe("an entry stored active that no run holds, its stack wanting another lane's PR", () => {
  it.effect("after its job failed for a while: held, and the lane goes on", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        twoStacks(s);
        s.addPr(pr(6));
      }),
    );
    let mainFailed = false;
    let releaseStarted = false;
    run.rebase.maxRebases = 20;
    run.rebase.custom = (job) => {
      if (job.trunk === "release" && !releaseStarted) {
        releaseStarted = true;
        return { after: Duration.minutes(15), result: run.rebase.rebase(job, "resolve") };
      }
      if (job.trunk === "main" && !mainFailed) {
        mainFailed = true;
        return {
          after: Duration.seconds(10),
          result: { kind: "error", reason: "the sandbox hiccuped", agentUnavailable: null },
        };
      }
      return { result: run.rebase.rebase(job, "resolve") };
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.gen(function* () {
            if (!mainFailed || !releaseStarted) return false;
            return Option.isNone(yield* Effect.flatMap(QueueStore, (q) => q.run("main")));
          }),
        );
        const before = Option.getOrThrow(yield* run.savedLane("main"));
        expect(before.entries.find((e) => e.number === 20)?.state.kind).toBe("active");
        const s = run.gh.state;
        oneJoins20(s);
        s.addPr(pr(8));
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* run.lane()).toContainEqual([20, HELD_ON_1]);
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toContain(8);
        yield* ticks(run, 10, () => run.merged().includes(6) && run.merged().includes(8));
        expect(run.merged()).toEqual(expect.arrayContaining([6, 8]));
        expect(run.merged()).not.toContain(3);
        yield* onePrOneLane;
      }),
      run.layer,
    );
  });

  it.effect("after a merge it was resuming was given up: held, and the lane goes on", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        twoStacks(s);
        s.addPr(pr(6));
      }),
    );
    const seen = slowFirst(run, { release: 15, main: 2 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 2));
        // A merge of stack 20 left to resume, with no run: as a cut mid-merge leaves it.
        const head3 = run.gh.state.head(pr(3));
        const lane = Option.getOrThrow(yield* run.savedLane("main"));
        yield* seed(
          Effect.gen(function* () {
            yield* (yield* RepoStore).saveLane("main", {
              ...lane,
              merging: Option.some({ number: pr(20), prs: [pr(3)], top: pr(3), head: head3 }),
            });
            yield* (yield* QueueStore).deleteRun("main");
          }),
        );
        oneJoins20(run.gh.state);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* run.lane()).toContainEqual([20, HELD_ON_1]);
        yield* ticks(run, 10, () => run.merged().includes(6));
        expect(run.merged()).toContain(6);
        expect(run.merged()).not.toContain(3);
        yield* onePrOneLane;
      }),
      run.layer,
    );
  });
});

describe("a hold of the author's own, and a wait for another lane", () => {
  it.effect("outranked by the wait, then again once the wait ends: told once", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        twoStacks(s);
        s.pr(3).isDraft = true;
      }),
    );
    const seen = slowFirst(run, { release: 15, main: 2 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.has("release")));
        expect(onHoldComments(run, 3)).toHaveLength(1);
        oneJoins20(run.gh.state);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        // The wait outranks the draft, which it keeps to tell of.
        expect(yield* run.lane()).toContainEqual([
          20,
          'Held(OtherQueue { trunk: "release", number: 1, over: Layer { number: 3, hold: Draft } })',
        ]);
        yield* ticks(run, 20, () => run.merged().includes(2));
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* run.lane()).toContainEqual([20, "Held(Layer { number: 3, hold: Draft })"]);
        expect(onHoldComments(run, 3)).toHaveLength(1);
        // PR 1, let in, joins a stack held for its draft layer: told that, once.
        expect(onHoldComments(run, 1)).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect("lifted while the wait stood: its end told once the wait ends", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        twoStacks(s);
        s.addPr(pr(5));
        s.pr(3).isDraft = true;
      }),
    );
    const seen = slowFirst(run, { release: 15, main: 2 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 2));
        expect(run.commentsOn(pr(3)).at(-1)).toContain("the PR is a draft");
        oneJoins20(run.gh.state);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        run.gh.state.pr(3).isDraft = false;
        yield* ticks(run, 20, () => (run.commentsOn(pr(3)).at(-1) ?? "").includes("No longer"));
        expect(run.commentsOn(pr(3)).filter((c) => c.startsWith("No longer on hold"))).toHaveLength(
          1,
        );
        expect(onHoldComments(run, 3)).toHaveLength(1);
        yield* ticks(run, 20, () => run.merged().includes(3));
        expect(run.merged()).toContain(3);
      }),
      run.layer,
    );
  });
});

describe("a label taken off a held stack's layer", () => {
  /** Release runs stack 10 for 15 minutes; PR 1 moves to main's stack 20, which is held. */
  const moved = () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        twoStacks(s);
        s.addPr(pr(5));
        s.pr(5).labels = [TRIGGER, "mergeloop:priority"];
      }),
    );
    const seen = slowFirst(run, { release: 15, main: 15 });
    const held = Effect.gen(function* () {
      yield* run.webhook();
      yield* run.alarms(Effect.sync(() => seen.size === 2));
      oneJoins20(run.gh.state);
      yield* run.alarms(Effect.map(run.kinds(pr(3)), (ks) => ks.includes("held")));
    });
    return { run, held };
  };

  it.effect("ends that stack alone: the other lane's stack goes on, its PR merges", () => {
    const { run, held } = moved();
    return Effect.provide(
      Effect.gen(function* () {
        yield* held;
        const s = run.gh.state;
        s.pr(3).labels = [];
        yield* run.alarms(Effect.map(run.kinds(pr(3)), (ks) => ks.includes("dequeued")));
        yield* run.quiet();
        expect(run.merged()).toContain(2);
        expect(s.pr(2).labels).not.toContain(TRIGGER);
        expect(yield* run.kinds(pr(2))).not.toContain("cancelled");
        expect(run.commentsOn(pr(2)).filter((c) => c.includes("label was removed"))).toEqual([]);
        // Stack 20, PR 1 in it, left the queue with its label: neither is queued, nor merged.
        expect(s.pr(1).labels).not.toContain(TRIGGER);
        expect(s.pr(3).labels).not.toContain(TRIGGER);
        expect(run.merged()).not.toContain(1);
        expect(run.merged()).not.toContain(3);
        yield* onePrOneLane;
      }),
      run.layer,
    );
  });

  it.effect("off the other lane's stack: it ends alone, the PR that moved keeps its label", () => {
    const { run, held } = moved();
    return Effect.provide(
      Effect.gen(function* () {
        yield* held;
        const s = run.gh.state;
        // PR 1's own record of its labelling, which the cancel of a stack it left keeps.
        yield* seed((yield* RepoStore).setLabelHead(pr(1), TRIGGER, "pr-1-v0"));
        // PR 2's author ends stack 10, which no longer lists PR 1.
        s.pr(2).labels = [];
        yield* run.alarms(Effect.map(run.kinds(pr(2)), (ks) => ks.includes("cancelled")));
        expect(s.pr(1).labels).toContain(TRIGGER);
        expect(yield* run.kinds(pr(1))).not.toContain("cancelled");
        expect(yield* (yield* RepoStore).labelHead(pr(1), TRIGGER)).toEqual(Option.some("pr-1-v0"));
        expect(run.commentsOn(pr(1)).filter((c) => c.includes("label was removed"))).toEqual([]);
        expect(run.commentsOn(pr(2)).filter((c) => c.includes("label was removed"))).toHaveLength(
          1,
        );
        yield* run.quiet();
        expect(run.merged()).toEqual(expect.arrayContaining([1, 3]));
        expect(run.merged()).not.toContain(2);
        yield* onePrOneLane;
      }),
      run.layer,
    );
  });

  it.effect(
    "the other lane's read of its stack failing: nothing unlabelled, nothing dequeued",
    () => {
      const { run, held } = moved();
      // Fails release's job's read of stack 10 once, right after it read the stack's PRs.
      let failing = false;
      const last: Array<string> = [];
      run.onCall = (_, name, args) =>
        Effect.sync(() => {
          const at = `${name} ${String(args[1])}`;
          if (failing && at === "stackLayers 10" && last.join() === "pullRequest 1,pullRequest 2") {
            failing = false;
            run.gh.state.failNext.push("stackLayers");
          }
          last.push(at);
          if (last.length > 2) last.shift();
        });
      return Effect.provide(
        Effect.gen(function* () {
          yield* held;
          const s = run.gh.state;
          failing = true;
          yield* run.quiet();
          expect(failing).toBe(false);
          expect(s.pr(2).labels).not.toContain(TRIGGER);
          expect(run.merged()).toContain(2);
          for (const n of [1, 2]) expect(yield* run.kinds(pr(n))).not.toContain("cancelled");
          expect(yield* run.kinds(pr(2))).not.toContain("dequeued");
          expect(run.merged()).toEqual(expect.arrayContaining([1, 2, 3]));
        }),
        run.layer,
      );
    },
  );
});

describe("the moved PR's label off, the other lane's read of its stack failing", () => {
  it.effect("that lane's stack goes on: nothing of it unlabelled, cancelled or dequeued", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        twoStacks(s);
        s.addPr(pr(5));
        s.pr(5).labels = [TRIGGER, "mergeloop:priority"];
      }),
    );
    const seen = slowFirst(run, { release: 15, main: 15 });
    // Fails release's job's read of stack 10 once, right after it read the stack's PRs.
    let failing = false;
    const last: Array<string> = [];
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        const at = `${name} ${String(args[1])}`;
        if (failing && at === "stackLayers 10" && last.join() === "pullRequest 1,pullRequest 2") {
          failing = false;
          run.gh.state.failNext.push("stackLayers");
        }
        last.push(at);
        if (last.length > 2) last.shift();
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 2));
        const s = run.gh.state;
        oneJoins20(s);
        yield* run.alarms(Effect.map(run.kinds(pr(3)), (ks) => ks.includes("held")));
        s.pr(1).labels = [];
        failing = true;
        yield* run.quiet();
        expect(failing).toBe(false);
        expect(run.merged()).toEqual([5, 2]);
        expect(yield* run.kinds(pr(2))).not.toContain("cancelled");
        expect(yield* run.kinds(pr(2))).not.toContain("dequeued");
        expect(run.commentsOn(pr(2)).filter((c) => c.includes("label was removed"))).toEqual([]);
        expect(run.commentsOn(pr(1)).filter((c) => c.includes("label was removed"))).toHaveLength(
          1,
        );
        yield* onePrOneLane;
      }),
      run.layer,
    );
  });
});

describe("a lane that syncs first, and another lane's held entry left by its read", () => {
  it.effect("does not take a PR that entry still holds", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        releaseToo(s, "[next, release]");
        s.addBranch("next");
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.pr(1).baseRefName = "next";
        for (const n of [1, 2])
          s.pr(n).stack = Option.some({ number: pr(10), baseRefName: "next" });
        s.addPr(pr(6));
        s.pr(6).baseRefName = "release";
        s.pr(6).labels = [TRIGGER, "mergeloop:priority"];
        s.addStack(pr(20), [pr(3), pr(4)], [pr(3), pr(4)]);
        s.pr(3).baseRefName = "release";
        for (const n of [3, 4])
          s.pr(n).stack = Option.some({ number: pr(20), baseRefName: "release" });
        s.addPr(pr(5));
        s.pr(5).labels = [TRIGGER, "mergeloop:priority"];
        s.addStack(pr(30), [pr(7)], [pr(7)]);
      }),
    );
    const seen = slowFirst(run, { next: 20, release: 15, main: 15 });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => seen.size === 3));
        // PR 1, which next holds, joins release's stack 20: release holds it on PRs 3 and 4.
        const s = run.gh.state;
        s.pr(1).stack = Option.some({ number: pr(20), baseRefName: "release" });
        s.pr(1).baseRefName = "release";
        s.stacks.set(pr(10), [pr(2)]);
        s.stacks.set(pr(20), [pr(1), pr(3), pr(4)]);
        s.pr(3).baseRefName = s.pr(1).headRefName;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        const e20 = Option.getOrThrow(yield* run.savedLane("release")).entries.find(
          (e) => e.number === 20,
        );
        expect(e20?.layers).toEqual([pr(3), pr(4)]);
        // PR 4 moves to main's stack 30, while the read leaves release's stack 20 as it is: a new
        // layer whose label GitHub refuses.
        s.pr(4).stack = Option.some({ number: pr(30), baseRefName: "main" });
        s.pr(4).baseRefName = "main";
        s.stacks.set(pr(30), [pr(4), pr(7)]);
        s.pr(7).baseRefName = s.pr(4).headRefName;
        s.addPr(pr(8));
        s.pr(8).labels = [];
        s.pr(8).stack = Option.some({ number: pr(20), baseRefName: "release" });
        s.pr(8).baseRefName = s.pr(3).headRefName;
        s.stacks.set(pr(20), [pr(1), pr(3), pr(8)]);
        s.failNext.push("addLabel");
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        yield* onePrOneLane;
        const e30 = Option.getOrThrow(yield* run.savedLane("main")).entries.find(
          (e) => e.number === 30,
        );
        expect(e30?.state).toEqual({
          kind: "held",
          hold: { kind: "other_queue", trunk: "release", number: pr(4) },
        });
        expect(e30?.layers).toEqual([pr(7)]);
        expect(run.merged()).not.toContain(4);
      }),
      run.layer,
    );
  });
});
