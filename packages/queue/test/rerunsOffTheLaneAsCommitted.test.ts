// A rerun beside the lane is worked once a tick, in the pass of the trunk the read queues its PR
// into. Its row ends on what the read shows (its PR in no queue, its head moved) or at its
// deadline, never on where the lanes hold its unit. At the deadline, an ask never made is given up
// unasked; one asked and failed, or answered, is refused if its unit is in its lane, and dropped
// silently if not.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady, NotPorted } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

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
  s.required = ["ci"];
  s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
  s.actions = true;
};

/** Stack 10 of PRs 1 and 2, PR 1's `ci` failed. */
const stack10 = (s: State) => {
  s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
  failedOn1(s);
  s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
};

/** A stale failed label on PR `n` that GitHub never takes off: its stack is left every tick. */
const leftEveryTick = (s: State, n: number) => {
  s.pr(pr(n)).labels = [...s.pr(pr(n)).labels, "mergeloop:failed"];
  s.refusingLabelsOn.push(pr(n));
};

describe("a rerun beside the lane, as the lanes are committed", () => {
  it.effect("answered, its PR retargeted onto a branch with no queue, is dropped at once", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        failedOn1(s);
        s.rerunNeverStarts = true;
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* rerunRows)[0]?.id.endsWith("/answered")).toBe(true);
        run.gh.state.addBranch("feature");
        run.gh.state.retarget(pr(1), "feature");
        yield* stepBy(run, Duration.seconds(30));
        expect(yield* rerunRows).toEqual([]);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("not yet answered, its PR retargeted onto a branch with no queue, asks nothing", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        failedOn1(s);
        s.failNext = ["rerunFailedJobs"];
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        run.gh.state.addBranch("feature");
        run.gh.state.retarget(pr(1), "feature");
        yield* stepBy(run, Duration.seconds(30));
        expect(asks(run)).toHaveLength(1);
        expect(yield* rerunRows).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("of a layer taken off a stack the read leaves, and pushed green, is dropped", () => {
    const run = Run.new(
      new Fake((s) => {
        stack10(s);
        s.rerunNeverStarts = true;
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* rerunRows).toHaveLength(1);
        // PR 1 off the stack, pushed green; stack 10, now PR 2 alone, is left every tick.
        const s = run.gh.state;
        s.pr(pr(1)).stack = Option.none();
        s.stacks.set(pr(10), [pr(2)]);
        s.pr(pr(2)).baseRefName = "main";
        leftEveryTick(s, 2);
        s.push(pr(1), "pr-1-green");
        s.checksOn.set("pr-1-green", new Map([["ci", "Passed"]]));
        for (let i = 0; i < 6 && !run.merged().includes(1); i++) yield* stepBy(run, "1 minute");
        expect(yield* rerunRows).toEqual([]);
        expect(run.merged()).toContain(1);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("of a stack the read leaves every tick ends by its deadline", () => {
    const run = Run.new(
      new Fake((s) => {
        stack10(s);
        s.rerunNeverStarts = true;
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* rerunRows)[0]?.id.endsWith("/answered")).toBe(true);
        leftEveryTick(run.gh.state, 2);
        yield* stepBy(run, "1 minute");
        expect(yield* rerunRows).toHaveLength(1);
        for (let i = 0; i < 3; i++) yield* stepBy(run, "1 minute");
        // At its deadline, its stack's entry still in its lane: refused, once.
        expect(yield* rerunRows).toEqual([]);
        expect(asks(run)).toHaveLength(1);
        expect(yield* run.messages(1, "rerun-failed")).toHaveLength(1);
        expect(run.rebase.fixes).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect(
    "asked and failed, of a stack the read leaves every tick, is refused at its deadline",
    () => {
      const run = Run.new(
        new Fake((s) => {
          stack10(s);
          s.failNext = ["rerunFailedJobs"];
        }),
      ).jobsBesideTheLane(true);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(asks(run)).toHaveLength(1);
          leftEveryTick(run.gh.state, 2);
          yield* stepBy(run, "1 minute");
          expect(yield* rerunRows).toHaveLength(1);
          for (let i = 0; i < 3; i++) yield* stepBy(run, "1 minute");
          // Left every tick, it is never asked again; at its deadline, its ask having failed and its
          // stack's entry in its lane: refused, once.
          expect(asks(run)).toHaveLength(1);
          expect(yield* rerunRows).toEqual([]);
          expect(yield* run.messages(1, "rerun-failed")).toHaveLength(1);
          expect(run.rebase.fixes).toEqual([]);
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "of a lone PR another is stacked onto, its new stack's label write failing, holds",
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.addPr(pr(1));
          failedOn1(s);
          s.flaky = true;
          s.rerunLag = 1;
        }),
      ).jobsBesideTheLane(true);
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(asks(run)).toHaveLength(1);
          // PR 2, unlabelled, stacked onto PR 1: stack 10's label write fails once.
          const s = run.gh.state;
          s.addPr(pr(2));
          s.pr(pr(2)).labels = [];
          s.pr(pr(2)).baseRefName = s.pr(pr(1)).headRefName;
          s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
          s.stacks.set(pr(10), [pr(1), pr(2)]);
          s.pr(pr(1)).stack = Option.some({ number: pr(10), baseRefName: "main" });
          s.pr(pr(2)).stack = Option.some({ number: pr(10), baseRefName: "main" });
          s.failNext = ["addLabel"];
          yield* stepBy(run, Duration.seconds(30));
          expect(yield* rerunRows).toHaveLength(1);
          for (let i = 0; i < 10 && run.merged().length < 2; i++) yield* stepBy(run, "1 minute");
          expect(asks(run)).toHaveLength(1);
          expect(run.rebase.fixes).toEqual([]);
          expect([...run.merged()].sort()).toEqual([1, 2]);
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "answered, its PR let go by the sync, is read, says nothing, ends at its deadline",
    () => {
      let refuse = false;
      const run = Run.new(
        new Fake((s) => {
          s.addPr(pr(1));
          failedOn1(s);
          s.rerunNeverStarts = true;
        }),
      ).jobsBesideTheLane(true);
      run.billing = {
        gate: () =>
          refuse
            ? Effect.fail(new NotPorted({ feature: "billing", where: "test" }))
            : Effect.succeedNone,
        queued: () => Effect.void,
        jobStarted: () => Effect.void,
        jobEnded: () => Effect.void,
        jobRefused: () => Effect.void,
      };
      let readAfterLeaving = 0;
      run.onCall = (_, name, args) =>
        Effect.sync(() => {
          if (refuse && name === "checks" && args[1] === "pr-1-v0") readAfterLeaving += 1;
        });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect((yield* rerunRows)[0]?.id.endsWith("/answered")).toBe(true);
          // Billing cannot be checked: the sync lets PR 1 go; the read still queues it.
          refuse = true;
          yield* stepBy(run, "1 minute");
          expect(yield* rerunRows).toHaveLength(1);
          expect(readAfterLeaving).toBe(1);
          // Its label taken off as it left, then its deadline: dropped, nothing said.
          yield* stepBy(run, "1 minute");
          expect(readAfterLeaving).toBe(1);
          expect(yield* rerunRows).toEqual([]);
          expect(yield* run.kinds(pr(1))).not.toContain("rerun-failed");
          expect(asks(run)).toHaveLength(1);
          expect(run.rebase.fixes).toEqual([]);
        }),
        run.layer,
      );
    },
  );

  it.effect("answered, its PR retargeted to another trunk, is read once a tick there", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addBranch("release");
        s.addPr(pr(1));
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
        run.gh.state.retarget(pr(1), "release");
        reads = 0;
        yield* stepBy(run, "1 minute");
        expect(reads).toBe(1);
        // At its deadline: refused once release has taken PR 1 in.
        yield* stepBy(run, "1 minute");
        const kinds = yield* run.kinds(pr(1));
        expect(kinds.indexOf("rerun-failed")).toBeGreaterThan(kinds.lastIndexOf("enqueued"));
      }),
      run.layer,
    );
  });

  it.effect("not yet answered, its PR waiting for its new lane to take it, asks nothing", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addBranch("release");
        s.addPr(pr(1));
        s.pr(pr(1)).baseRefName = "release";
        failedOn1(s);
        s.flaky = true;
        s.failNext = ["rerunFailedJobs"];
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        // Retargeted to main, whose pass comes first: release still holds PR 1 there.
        run.gh.state.retarget(pr(1), "main");
        yield* stepBy(run, Duration.seconds(30));
        // Release let PR 1 go in its pass, after main's: main has not taken it in yet.
        expect((yield* run.kinds(pr(1))).filter((k) => k === "enqueued")).toHaveLength(1);
        expect(asks(run)).toHaveLength(1);
        expect(yield* rerunRows).toHaveLength(1);
        for (let i = 0; i < 10 && !run.merged().includes(1); i++) yield* stepBy(run, "1 minute");
        expect(run.merged()).toContain(1);
        expect(asks(run)).toHaveLength(2);
        expect(run.gh.state.rerunsAlreadyRunning).toBe(0);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
        expect(run.rebase.fixes).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("whose branch is gone at the head read is dropped as moved", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        failedOn1(s);
        s.failNext = ["rerunFailedJobs"];
      }),
    ).jobsBesideTheLane(true);
    let armed = false;
    let gone = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (armed && !gone && name === "branchSha" && args[1] === "pr-1") {
          gone = true;
          run.gh.state.notFoundNext = ["branchSha"];
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        armed = true;
        yield* stepBy(run, Duration.seconds(30));
        expect(gone).toBe(true);
        expect(asks(run)).toHaveLength(1);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
      }),
      run.layer,
    );
  });
  it.effect("holds its failing layer's PR alone: a green layer taken off its stack goes on", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.required = ["ci"];
        s.actions = true;
        s.checksOn.set(s.head(pr(1)), new Map([["ci", "Passed"]]));
        s.checksOn.set(s.head(pr(2)), new Map([["ci", "Failed"]]));
        s.rerunNeverStarts = true;
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* rerunRows).toHaveLength(1);
        // PR 1, green, off the stack: PR 2's rerun is no reason to hold it.
        const s = run.gh.state;
        s.pr(pr(1)).stack = Option.none();
        s.stacks.set(pr(10), [pr(2)]);
        s.pr(pr(2)).baseRefName = "main";
        yield* stepBy(run, Duration.seconds(30));
        expect(run.merged()).toContain(1);
        expect(yield* rerunRows).toHaveLength(1);
      }),
      run.layer,
    );
  });
});
