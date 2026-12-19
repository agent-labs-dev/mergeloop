// A rerun beside the lane is for one PR at one head, not for its unit's shape: GitHub runs that
// commit's jobs again whatever stack the PR is in, and a rerun publishes nothing. Its row holds
// whatever unit the PR is in now, on whatever trunk it is queued into, until GitHub shows the runs
// going or `RERUN_STARTS_WITHIN` is up. It is dropped, nothing said, once the PR is out of every
// queue or its head moved. A unit the read left for a later tick keeps its row as it is. While
// billing's gate holds, a row not yet answered asks nothing. A job that publishes is still
// dropped on a reshape.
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

/** Ticks a minute apart until `done`, at most `n` times. */
const ticks = (run: Run, n: number, done: () => boolean = () => false) =>
  Effect.gen(function* () {
    for (let i = 0; i < n && !done(); i++) {
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tick();
    }
  });

/** PR 1's `ci` failed on an Actions run a flaky job passes on, GitHub slow to show it running. */
const flakyOn1 = (s: State) => {
  s.required = ["ci"];
  s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
  s.actions = true;
  s.flaky = true;
  s.rerunLag = 1;
};

/** Stack 10 of PRs 1 and 2, PR 1's job flaky. */
const stack = () =>
  Run.new(
    new Fake((s) => {
      s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
      flakyOn1(s);
      s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
    }),
  ).jobsBesideTheLane(true);

/** One ask in all, no refusal, no fix, and each of `prs` merged. */
const once = (run: Run, prs: ReadonlyArray<number>) =>
  Effect.gen(function* () {
    expect(asks(run)).toHaveLength(1);
    expect(run.gh.state.rerunsAlreadyRunning).toBe(0);
    expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
    expect(run.rebase.fixes).toEqual([]);
    expect([...run.merged()].sort()).toEqual([...prs]);
  });

describe("a rerun beside the lane, for one PR at one head", () => {
  it.effect("keeps its row through a tick that left its stack for later", () => {
    const run = stack();
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        // A stale failed label on PR 2, whose removal GitHub fails once: the stack waits a tick.
        run.gh.state.pr(pr(2)).labels = [...run.gh.state.pr(pr(2)).labels, "mergeloop:failed"];
        run.gh.state.failNext = ["removeLabel"];
        yield* run.tick();
        expect(yield* rerunRows).toHaveLength(1);
        yield* ticks(run, 15, () => run.merged().length === 2);
        yield* once(run, [1, 2]);
      }),
      run.layer,
    );
  });

  it.effect(
    "a rebase beside the lane is not stopped by a tick that left its stack for later",
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
          s.pr(pr(2)).conflicting = true;
        }),
      ).jobsBesideTheLane(true);
      run.rebase.lost = true;
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          const [job] = run.rebase.started;
          expect(job).toBeDefined();
          run.gh.state.pr(pr(2)).labels = [...run.gh.state.pr(pr(2)).labels, "mergeloop:failed"];
          run.gh.state.failNext = ["removeLabel"];
          yield* ticks(run, 1);
          expect(run.rebase.cancelled).toEqual([]);
          const rows = yield* Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY));
          expect(rows.map((r) => r.id)).toContain(job);
        }),
        run.layer,
      );
    },
  );

  it.effect("holds PR 1 unstacked from its stack, and asks once", () => {
    const run = stack();
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const s = run.gh.state;
        s.pr(pr(1)).stack = Option.none();
        s.pr(pr(2)).stack = Option.none();
        s.stacks.delete(pr(10));
        yield* ticks(run, 15, () => run.merged().includes(1));
        // PR 2 still targets PR 1's branch, which has no queue.
        yield* once(run, [1]);
      }),
      run.layer,
    );
  });

  it.effect("holds the stack a PR is stacked onto PR 1, and asks once", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        flakyOn1(s);
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const s = run.gh.state;
        s.addPr(pr(2));
        s.pr(pr(2)).baseRefName = s.pr(pr(1)).headRefName;
        s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
        s.stacks.set(pr(10), [pr(1), pr(2)]);
        s.pr(pr(1)).stack = Option.some({ number: pr(10), baseRefName: "main" });
        s.pr(pr(2)).stack = Option.some({ number: pr(10), baseRefName: "main" });
        yield* ticks(run, 15, () => run.merged().length === 2);
        yield* once(run, [1, 2]);
      }),
      run.layer,
    );
  });

  it.effect("follows PR 1 retargeted from release to main, and asks once", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addBranch("release");
        s.addPr(pr(1));
        s.pr(pr(1)).baseRefName = "release";
        flakyOn1(s);
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        run.gh.state.pr(pr(1)).baseRefName = "main";
        yield* ticks(run, 15, () => run.merged().includes(1));
        yield* once(run, [1]);
      }),
      run.layer,
    );
  });

  it.effect("is dropped, nothing said, once PR 1 is retargeted onto a branch with no queue", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addBranch("feature");
        flakyOn1(s);
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* rerunRows).toHaveLength(1);
        run.gh.state.pr(pr(1)).baseRefName = "feature";
        yield* ticks(run, 3);
        expect(yield* rerunRows).toEqual([]);
        expect(asks(run)).toHaveLength(1);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
        expect(run.merged()).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("is dropped, nothing said, once PR 1's label comes off", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        flakyOn1(s);
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        run.gh.state.pr(pr(1)).labels = [];
        yield* ticks(run, 2);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("a rebase beside the lane is still stopped when its stack is reshaped", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.pr(pr(2)).conflicting = true;
      }),
    ).jobsBesideTheLane(true);
    run.rebase.lost = true;
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const [job] = run.rebase.started;
        expect(job).toBeDefined();
        const s = run.gh.state;
        s.pr(pr(1)).stack = Option.none();
        s.pr(pr(2)).stack = Option.none();
        s.stacks.delete(pr(10));
        yield* ticks(run, 1);
        expect(run.rebase.cancelled).toContain(job);
      }),
      run.layer,
    );
  });
});

describe("a rerun beside the lane pushed to", () => {
  it.effect("not yet answered: GitHub is not asked on the old head", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        flakyOn1(s);
        s.rerunLag = 0;
        s.failNext = ["rerunFailedJobs"];
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        run.gh.state.push(pr(1), "pr-1-green");
        run.gh.state.checksOn.set("pr-1-green", new Map([["ci", "Passed"]]));
        yield* ticks(run, 5, () => run.merged().includes(1));
        expect(asks(run)).toHaveLength(1);
        expect(run.gh.state.reran).toEqual([]);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
        expect(run.merged()).toEqual([1]);
      }),
      run.layer,
    );
  });

  it.effect("answered: the new head is judged at the next tick, nothing said of the old", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        flakyOn1(s);
        s.rerunLag = 0;
        s.rerunNeverStarts = true;
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        run.gh.state.push(pr(1), "pr-1-green");
        run.gh.state.checksOn.set("pr-1-green", new Map([["ci", "Passed"]]));
        yield* ticks(run, 3, () => run.merged().includes(1));
        expect(run.merged()).toEqual([1]);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
      }),
      run.layer,
    );
  });
});

describe("a rerun beside the lane not yet answered, while billing", () => {
  const gated = (on: () => "hold" | "refuse" | undefined) => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        flakyOn1(s);
        s.rerunLag = 0;
        s.failNext = ["rerunFailedJobs"];
      }),
    ).jobsBesideTheLane(true);
    run.billing = {
      gate: () => {
        const now = on();
        if (now === "refuse")
          return Effect.fail(new NotPorted({ feature: "billing", where: "test" }));
        if (now === "hold")
          return Effect.succeed(
            Option.some({
              reason: { kind: "no_subscription" } as const,
              comment: "No subscription.",
            }),
          );
        return Effect.succeedNone;
      },
      queued: () => Effect.void,
      jobStarted: () => Effect.void,
      jobEnded: () => Effect.void,
      jobRefused: () => Effect.void,
    };
    return run;
  };

  it.effect("holds the workspace, asks nothing", () => {
    let gate: "hold" | undefined;
    const run = gated(() => gate);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        gate = "hold";
        yield* ticks(run, 1);
        expect(asks(run)).toHaveLength(1);
        expect(run.gh.state.reran).toEqual([]);
        expect(yield* rerunRows).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect("cannot be checked, asks nothing", () => {
    let gate: "refuse" | undefined;
    const run = gated(() => gate);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        gate = "refuse";
        // Its labels refused, so the PR stays in the lane while billing cannot be checked.
        run.gh.state.refusingLabelsOn.push(pr(1));
        yield* ticks(run, 1);
        expect(asks(run)).toHaveLength(1);
        expect(run.gh.state.reran).toEqual([]);
      }),
      run.layer,
    );
  });
});
