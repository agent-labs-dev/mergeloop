// A rerun's PR the read has in two units, one taken in and one left (a stack's listing older or
// newer than the PR's own read): its row is judged with the unit whose entry its lane holds, as
// its sync committed it, one taken in before one left. A left stack that never entered a lane
// holds none.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

const asks = (run: Run) => run.gh.log.filter(([n]) => n === "rerunFailedJobs");

const rerunRows = Effect.map(
  Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY)),
  (rows) =>
    rows.filter((r) => r.id.includes("/rerun/")).map((r) => r.id.replace(/^.*\/rerun\/\d+/, "")),
);

const later = (run: Run, d: Duration.Input) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(d);
    yield* run.tick();
  });

const NEVER_STARTED = "GitHub did not start the failed jobs again within 2 minutes";

const refusals = (run: Run) =>
  Effect.gen(function* () {
    return {
      said: yield* run.messages(1, "rerun-failed"),
      noted: (yield* run.flakes()).filter((f) => f.kind === "refused").length,
    };
  });

/** PR 1's `ci` failed on an Actions run. */
const failedOn1 = (s: State) => {
  s.addPr(pr(1));
  s.required = ["ci"];
  s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
  s.actions = true;
};

/**
 * Stack `n` of PR `bottom` and PR 4 into `base`: PR 4 unlabelled, its label write refused, so the
 * read leaves the stack and it never enters a lane.
 */
const leftStack = (s: State, n: number, bottom: number, base = "main") => {
  s.addPr(pr(bottom));
  s.pr(pr(bottom)).baseRefName = base;
  s.pr(pr(bottom)).stack = Option.some({ number: pr(n), baseRefName: base });
  s.addPr(pr(4));
  s.pr(pr(4)).labels = [];
  s.pr(pr(4)).baseRefName = s.pr(pr(bottom)).headRefName;
  s.pr(pr(4)).stack = Option.some({ number: pr(n), baseRefName: base });
  s.stacks.set(pr(n), [pr(bottom), pr(4)]);
  s.refusingLabelsOn.push(pr(4));
};

describe("a rerun's PR in a unit taken in and in a left stack that never entered a lane", () => {
  it.effect("alone in its lane, held for its checks, its ask failed: asks in its lane", () => {
    const run = Run.new(
      new Fake((s) => {
        failedOn1(s);
        s.failNext = ["rerunFailedJobs"];
        leftStack(s, 10, 2);
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        expect(yield* rerunRows).toEqual(["/failed"]);
        // Stack 10's listing shows PR 1 too, which the PR's own read does not.
        run.gh.state.stacks.set(pr(10), [pr(2), pr(1), pr(4)]);
        yield* later(run, "10 seconds");
        expect(yield* run.lane()).toEqual([[1, 'Held(PrepChecks { waiting: ["ci"] })']]);
        expect(asks(run)).toHaveLength(2);
        expect(yield* rerunRows).toEqual(["/failed/answered"]);
      }),
      run.layer,
    );
  });

  it.effect("alone in its lane at its deadline, answered: refused, and not asked again", () => {
    const run = Run.new(
      new Fake((s) => {
        failedOn1(s);
        s.rerunNeverStarts = true;
        leftStack(s, 10, 2);
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        const s = run.gh.state;
        s.stacks.set(pr(10), [pr(2), pr(1), pr(4)]);
        yield* later(run, "2 minutes");
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([1]);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* refusals(run)).toEqual({ said: [NEVER_STARTED], noted: 1 });
        s.stacks.set(pr(10), [pr(2), pr(4)]);
        yield* later(run, "10 seconds");
        expect(asks(run)).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect("alone in its lane, the left stack on another trunk: refused at its deadline", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addBranch("release");
        failedOn1(s);
        s.rerunNeverStarts = true;
        leftStack(s, 10, 2, "release");
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([1]);
        run.gh.state.stacks.set(pr(10), [pr(2), pr(1), pr(4)]);
        yield* later(run, "2 minutes");
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([1]);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* refusals(run)).toEqual({ said: [NEVER_STARTED], noted: 1 });
      }),
      run.layer,
    );
  });

  it.effect("a layer of a stack in its lane, at its deadline, answered: refused", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.actions = true;
        s.rerunNeverStarts = true;
        s.addStack(pr(10), [pr(2), pr(1)], [pr(2), pr(1)]);
        s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
        s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
        leftStack(s, 20, 3);
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([10]);
        // Stack 20's listing shows PR 1 mid-move, which stack 10's still lists.
        run.gh.state.stacks.set(pr(20), [pr(3), pr(1), pr(4)]);
        yield* later(run, "2 minutes");
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([10]);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* refusals(run)).toEqual({ said: [NEVER_STARTED], noted: 1 });
      }),
      run.layer,
    );
  });
});

describe("a rerun's PR unstacked from a stack its lane holds, which the read leaves", () => {
  it.effect("in its lane alone too, held for its checks: asks there", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.actions = true;
        s.failNext = ["rerunFailedJobs"];
        s.addStack(pr(10), [pr(2), pr(1)], [pr(2), pr(1)]);
        s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
        s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        expect(yield* rerunRows).toEqual(["/failed"]);
        const s = run.gh.state;
        // PR 1 off the stack; stack 10, still listing it, left by the read with a new layer.
        s.pr(pr(1)).stack = Option.none();
        s.pr(pr(1)).baseRefName = "main";
        s.addPr(pr(4));
        s.pr(pr(4)).labels = [];
        s.pr(pr(4)).baseRefName = s.pr(pr(1)).headRefName;
        s.pr(pr(4)).stack = Option.some({ number: pr(10), baseRefName: "main" });
        s.stacks.set(pr(10), [pr(2), pr(1), pr(4)]);
        s.refusingLabelsOn.push(pr(4));
        yield* later(run, "10 seconds");
        expect(yield* run.lane()).toEqual([
          [10, 'Held(PrepChecks { waiting: ["ci"] })'],
          [1, 'Held(PrepChecks { waiting: ["ci"] })'],
        ]);
        expect(asks(run)).toHaveLength(2);
        expect(yield* rerunRows).toEqual(["/failed/answered"]);
      }),
      run.layer,
    );
  });
});

describe("a rerun's PR in two stacks the read leaves, one its lane holds", () => {
  // Stack 10 of PRs `held` and 3, PR 3's `ci` failed, in main's lane; stack 20 of PRs `other` and
  // 5, PR 5 unlabelled, its label write refused: stack 20 never enters a lane. Each order of the
  // two stacks in the read.
  for (const [held, other, order] of [
    [2, 1, "the other stack read first"],
    [1, 2, "the held stack read first"],
  ] as const)
    it.effect(`${order}, at its deadline, answered: refused with the held one`, () => {
      const run = Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.actions = true;
          s.rerunNeverStarts = true;
          s.addStack(pr(10), [pr(held), pr(3)], [pr(held), pr(3)]);
          s.checksOn.set(s.head(pr(held)), new Map([["ci", "Passed"]]));
          s.checksOn.set(s.head(pr(3)), new Map([["ci", "Failed"]]));
          s.addPr(pr(other));
          s.pr(pr(other)).stack = Option.some({ number: pr(20), baseRefName: "main" });
          s.addPr(pr(5));
          s.pr(pr(5)).labels = [];
          s.pr(pr(5)).baseRefName = s.pr(pr(other)).headRefName;
          s.pr(pr(5)).stack = Option.some({ number: pr(20), baseRefName: "main" });
          s.stacks.set(pr(20), [pr(other), pr(5)]);
          s.refusingLabelsOn.push(pr(5));
        }),
      ).jobsBesideTheLane(true);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([10]);
          expect(yield* rerunRows).toEqual(["/answered"]);
          const s = run.gh.state;
          // Stack 10 left too, a new layer's label refused; stack 20's listing shows PR 3 mid-move.
          s.addPr(pr(4));
          s.pr(pr(4)).labels = [];
          s.pr(pr(4)).baseRefName = s.pr(pr(3)).headRefName;
          s.pr(pr(4)).stack = Option.some({ number: pr(10), baseRefName: "main" });
          s.stacks.set(pr(10), [pr(held), pr(3), pr(4)]);
          s.refusingLabelsOn.push(pr(4));
          s.stacks.set(pr(20), [pr(other), pr(3), pr(5)]);
          yield* later(run, "2 minutes");
          expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([10]);
          expect(yield* rerunRows).toEqual([]);
          // Told on the held stack's layers, noted on PR 3's head once; nothing on stack 20's.
          expect(yield* run.messages(3, "rerun-failed")).toEqual([NEVER_STARTED]);
          expect(yield* run.messages(held, "rerun-failed")).toEqual([NEVER_STARTED]);
          expect(yield* run.messages(other, "rerun-failed")).toEqual([]);
          expect(
            (yield* run.flakes()).filter((f) => f.kind === "refused").map((f) => f.pr),
          ).toEqual([3]);
        }),
        run.layer,
      );
    });
});
