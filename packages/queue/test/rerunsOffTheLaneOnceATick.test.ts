// A rerun's row is worked once a tick, with one unit: in the first pass whose lane, as its sync
// committed it, holds the entry of a unit the read has its PR in, and judged with that unit; held
// by no lane, after every pass, as out of its lane. A unit taken in that its own trunk's sync kept
// out (another lane holds its PR) is never the one it is judged with, and a lane that changes in a
// pass changes nothing of what a later pass does with it.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import type * as Duration from "effect/Duration";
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
  (rows) =>
    rows.filter((r) => r.id.includes("/rerun/")).map((r) => r.id.replace(/^.*\/rerun\/\d+/, "")),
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

/** A new layer `n`, unlabelled, its label write refused, on `below` in stack `stack`: left. */
const leftBy = (s: State, n: number, below: number, stack: number, base: string) => {
  s.addPr(pr(n));
  s.pr(pr(n)).labels = [];
  s.pr(pr(n)).baseRefName = s.pr(pr(below)).headRefName;
  s.pr(pr(n)).stack = Option.some({ number: pr(stack), baseRefName: base });
  s.refusingLabelsOn.push(pr(n));
};

const refusedOn = (run: Run, n: number) =>
  Effect.gen(function* () {
    return {
      said: yield* run.messages(n, "rerun-failed"),
      noted: (yield* run.flakes()).filter((f) => f.pr === n && f.kind === "refused").length,
    };
  });

describe("a rerun's PR taken in by a trunk whose lane keeps it out, its left stack held", () => {
  it.effect("the stack on release, the PR to main: refused in release's pass, asked once", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.rerunNeverStarts = true;
        s.addStack(pr(10), [pr(2), pr(1)], [pr(2), pr(1)]);
        s.pr(pr(2)).baseRefName = "release";
        for (const n of [1, 2])
          s.pr(pr(n)).stack = Option.some({ number: pr(10), baseRefName: "release" });
        s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
        s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(Option.getOrThrow(yield* run.laneInto("release"))).toEqual([10]);
        expect(asks(run)).toHaveLength(1);
        const s = run.gh.state;
        // PR 1 off the stack and onto main; stack 10, still listing it, left with a new layer.
        s.pr(pr(1)).stack = Option.none();
        s.pr(pr(1)).baseRefName = "main";
        leftBy(s, 4, 1, 10, "release");
        s.stacks.set(pr(10), [pr(2), pr(1), pr(4)]);
        yield* later(run, "2 minutes");
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([]);
        expect(Option.getOrThrow(yield* run.laneInto("release"))).toEqual([10]);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* refusedOn(run, 1)).toEqual({ said: [NEVER_STARTED], noted: 1 });
        // The listing moves on, release lets PR 1 go, and main takes it in: not asked again.
        s.refusingLabelsOn = [];
        s.stacks.set(pr(10), [pr(2), pr(4)]);
        s.pr(pr(4)).baseRefName = s.pr(pr(2)).headRefName;
        s.checksOn.set(s.head(pr(4)), new Map([["ci", "Passed"]]));
        s.pr(pr(2)).reviewDecision = Option.some("REVIEW_REQUIRED");
        yield* later(run, "10 seconds");
        yield* later(run, "10 seconds");
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([1]);
        expect(asks(run)).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect("the stack on main, the PR to release: refused in main's pass, asked once", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.rerunNeverStarts = true;
        s.addStack(pr(10), [pr(2), pr(1)], [pr(2), pr(1)]);
        s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
        s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([10]);
        expect(asks(run)).toHaveLength(1);
        const s = run.gh.state;
        s.pr(pr(1)).stack = Option.none();
        s.pr(pr(1)).baseRefName = "release";
        leftBy(s, 4, 1, 10, "main");
        s.stacks.set(pr(10), [pr(2), pr(1), pr(4)]);
        yield* later(run, "2 minutes");
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([10]);
        expect(yield* run.laneInto("release")).toEqual(Option.none());
        expect(yield* rerunRows).toEqual([]);
        expect(yield* refusedOn(run, 1)).toEqual({ said: [NEVER_STARTED], noted: 1 });
        s.refusingLabelsOn = [];
        s.stacks.set(pr(10), [pr(2), pr(4)]);
        s.pr(pr(4)).baseRefName = s.pr(pr(2)).headRefName;
        s.checksOn.set(s.head(pr(4)), new Map([["ci", "Passed"]]));
        s.pr(pr(2)).reviewDecision = Option.some("REVIEW_REQUIRED");
        yield* later(run, "10 seconds");
        yield* later(run, "10 seconds");
        expect(Option.getOrThrow(yield* run.laneInto("release"))).toEqual([1]);
        expect(asks(run)).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect("two stacks taken in on two trunks, the one held on main: refused there", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.rerunNeverStarts = true;
        s.addStack(pr(10), [pr(4), pr(5)], [pr(4), pr(5)]);
        s.checksOn.set(s.head(pr(4)), new Map([["ci", "Passed"]]));
        s.checksOn.set(s.head(pr(5)), new Map([["ci", "Failed"]]));
        // Stack 20 of PR 2 on release, read before stack 10.
        s.addStack(pr(20), [pr(2)], [pr(2)]);
        s.pr(pr(2)).baseRefName = "release";
        s.pr(pr(2)).stack = Option.some({ number: pr(20), baseRefName: "release" });
        s.pr(pr(2)).reviewDecision = Option.some("REVIEW_REQUIRED");
        s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(Option.getOrThrow(yield* run.laneInto("release"))).toEqual([20]);
        expect(asks(run)).toHaveLength(1);
        const s = run.gh.state;
        // Stack 20's listing shows PR 5 mid-move: main's lane keeps it, so release lets stack 20 go.
        s.stacks.set(pr(20), [pr(2), pr(5)]);
        yield* later(run, "2 minutes");
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([10]);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* refusedOn(run, 5)).toEqual({ said: [NEVER_STARTED], noted: 1 });
        s.stacks.set(pr(20), [pr(2)]);
        yield* later(run, "10 seconds");
        expect(asks(run)).toHaveLength(1);
      }),
      run.layer,
    );
  });
});

describe("a rerun's PR in two left stacks no lane holds, a lane changing in an earlier pass", () => {
  /** PR 1 in stack 20 on release and stack 10 on main, neither in a lane: each left. */
  const inTwoLeftStacks = (s: State) => {
    s.pr(pr(1)).stack = Option.some({ number: pr(20), baseRefName: "release" });
    leftBy(s, 5, 1, 20, "release");
    s.stacks.set(pr(20), [pr(1), pr(5)]);
    s.addPr(pr(3));
    s.pr(pr(3)).stack = Option.some({ number: pr(10), baseRefName: "main" });
    leftBy(s, 4, 3, 10, "main");
    s.stacks.set(pr(10), [pr(3), pr(1), pr(4)]);
  };

  it.effect("main taking in a new PR numbered as one stack: worked once in the tick", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.addPr(pr(1));
        s.pr(pr(1)).baseRefName = "release";
        s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
        s.rerunNeverStarts = true;
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        expect(yield* rerunRows).toEqual(["/answered"]);
        const s = run.gh.state;
        inTwoLeftStacks(s);
        s.addPr(pr(10));
        s.pr(pr(10)).isDraft = true;
        // Each pass that works the row reads its checks once: this read fails once.
        s.failNext = ["checks"];
        yield* later(run, "2 minutes");
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([10]);
        expect(s.failNext).toEqual([]);
        expect(yield* rerunRows).toEqual([]);
        // Main's lane holds an entry numbered 10, PR 10's, which stack 10 is taken for: entries
        // are matched by number alone. So the row is refused there, once.
        expect(yield* refusedOn(run, 1)).toEqual({ said: [NEVER_STARTED], noted: 1 });
      }),
      run.layer,
    );
  });

  it.effect("main's lane letting a merge go: worked once in the tick", () => {
    const run = Run.new(
      new Fake((s) => {
        releaseToo(s);
        s.rerunNeverStarts = true;
        s.addPr(pr(10));
        s.pr(pr(10)).reviewDecision = Option.some("REVIEW_REQUIRED");
        s.checksOn.set(s.head(pr(10)), new Map([["ci", "Passed"]]));
        s.addPr(pr(1));
        s.pr(pr(1)).baseRefName = "release";
        s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        const s = run.gh.state;
        yield* run.tick();
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([10]);
        expect(yield* rerunRows).toEqual(["/answered"]);
        // PR 10's merge cut half way, its run gone: main's next sync finishes it.
        s.pr(pr(10)).reviewDecision = Option.some("APPROVED");
        s.mergeHangs = Option.some("merged");
        expect(yield* run.tick()).toBe("cut");
        yield* seed((yield* QueueStore).deleteRun("main"));
        s.mergeHangs = Option.none();
        inTwoLeftStacks(s);
        s.failNext = ["checks", "checks"];
        yield* later(run, "10 seconds");
        expect(Option.getOrThrow(yield* run.laneInto("main"))).toEqual([]);
        expect(s.failNext).toEqual(["checks"]);
        expect(yield* rerunRows).toEqual(["/answered"]);
      }),
      run.layer,
    );
  });
});

describe("a rerun's PR in two left stacks on one trunk, one retargeted from a lane that holds it", () => {
  // Stack 10 of PRs 2 and 3, PR 3's `ci` failed, in `here`'s lane; stack 20 of PR 1 in `there`'s,
  // held by its review, then retargeted to `here` and left, listing PR 3 mid-move. Each way round:
  // the lane that holds stack 20's number is visited before or after the one that holds stack 10.
  for (const [here, there] of [
    ["main", "release"],
    ["release", "main"],
  ] as const)
    it.effect(`on ${here}, from ${there}: judged with the stack its own lane holds`, () => {
      const run = Run.new(
        new Fake((s) => {
          releaseToo(s);
          s.rerunNeverStarts = true;
          s.addStack(pr(10), [pr(2), pr(3)], [pr(2), pr(3)]);
          s.pr(pr(2)).baseRefName = here;
          for (const n of [2, 3])
            s.pr(pr(n)).stack = Option.some({ number: pr(10), baseRefName: here });
          s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
          s.checksOn.set(s.head(pr(3)), new Map([["ci", "Failed"]]));
          s.addStack(pr(20), [pr(1)], [pr(1)]);
          s.pr(pr(1)).baseRefName = there;
          s.pr(pr(1)).stack = Option.some({ number: pr(20), baseRefName: there });
          s.pr(pr(1)).reviewDecision = Option.some("REVIEW_REQUIRED");
          s.checksOn.set(s.head(pr(1)), new Map([["ci", "Passed"]]));
        }),
      ).jobsBesideTheLane(true);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(Option.getOrThrow(yield* run.laneInto(here))).toEqual([10]);
          expect(Option.getOrThrow(yield* run.laneInto(there))).toEqual([20]);
          expect(asks(run)).toHaveLength(1);
          const s = run.gh.state;
          s.pr(pr(1)).baseRefName = here;
          s.pr(pr(1)).stack = Option.some({ number: pr(20), baseRefName: here });
          leftBy(s, 5, 1, 20, here);
          s.stacks.set(pr(20), [pr(1), pr(3), pr(5)]);
          leftBy(s, 4, 3, 10, here);
          s.stacks.set(pr(10), [pr(2), pr(3), pr(4)]);
          yield* later(run, "2 minutes");
          expect(Option.getOrThrow(yield* run.laneInto(here))).toEqual([10]);
          expect(Option.getOrThrow(yield* run.laneInto(there))).toEqual([20]);
          expect(yield* rerunRows).toEqual([]);
          expect(yield* refusedOn(run, 3)).toEqual({ said: [NEVER_STARTED], noted: 1 });
          expect(yield* run.messages(2, "rerun-failed")).toEqual([NEVER_STARTED]);
          expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
          s.stacks.set(pr(20), [pr(1), pr(5)]);
          s.checksOn.set(s.head(pr(4)), new Map([["ci", "Passed"]]));
          yield* later(run, "10 seconds");
          expect(asks(run)).toHaveLength(1);
        }),
        run.layer,
      );
    });
});

describe("a rerun's PR in its lane, at its deadline, as the lane resumes a merge", () => {
  it.effect("untouched while its lane syncs nothing, refused once it does", () => {
    const run = Run.new(
      new Fake((s) => {
        s.required = ["ci"];
        s.actions = true;
        s.rerunNeverStarts = true;
        s.addPr(pr(1));
        s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
        s.addPr(pr(3));
        s.checksOn.set(s.head(pr(3)), new Map([["ci", "Passed"]]));
        s.pr(pr(3)).reviewDecision = Option.some("REVIEW_REQUIRED");
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* rerunRows).toEqual(["/answered"]);
        // Main's lane mid-merge of PR 3, which GitHub settles two reads later: no sync meanwhile.
        yield* seed(
          Effect.gen(function* () {
            const store = yield* RepoStore;
            const lane = yield* store.loadLane("main");
            yield* store.saveLane("main", {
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
        const s = run.gh.state;
        s.pr(pr(3)).reviewDecision = Option.some("APPROVED");
        s.mergePending = 2;
        yield* later(run, "2 minutes");
        expect(yield* rerunRows).toEqual(["/answered"]);
        expect(yield* refusedOn(run, 1)).toEqual({ said: [], noted: 0 });
        for (let i = 0; i < 4 && (yield* rerunRows).length > 0; i++)
          yield* later(run, "10 seconds");
        expect(run.merged()).toContain(3);
        expect(yield* refusedOn(run, 1)).toEqual({ said: [NEVER_STARTED], noted: 1 });
        expect(asks(run)).toHaveLength(1);
      }),
      run.layer,
    );
  });
});
