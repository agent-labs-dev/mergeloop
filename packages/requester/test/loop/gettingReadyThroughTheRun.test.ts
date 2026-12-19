// Getting a PR ready off the lane through the queue's loop, the requester's adapter and a stack's
// run: the Rust's `getting_ready` tests that a scripted runner can stand for, each named as the
// Rust names it. What of a Rust test is git's (the files a fix leaves, the commits it makes) is the
// script's to say, and is not asserted here.
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Fake, type State } from "../../../queue/test/support/FakeGitHub.ts";
import { jobsThrough, Run } from "../../../queue/test/support/Run.ts";
import { runnerOf, scriptedJobs, stackGitHubOf } from "./scriptedRunner.ts";

const MIN = 60_000;
const pr = (n: number) => n as PrNumber;

beforeAll(() => {
  jobsThrough.current = scriptedJobs;
});
afterAll(() => {
  jobsThrough.current = undefined;
});

/** Runs the loop until `minutes` in. */
const until = (run: Run, minutes: number) =>
  run.alarms(
    Effect.map(Clock.currentTimeMillis, (t) => t >= minutes * MIN),
    5_000,
  );
const wake = Effect.flatMap(Queue, (q) => q.wake);

/** A run with getting ready's jobs run beside the lane, as a deployment would. */
const ready = (setup: (s: State) => void) => Run.new(new Fake(setup)).jobsBesideTheLane(true);

/** A stack of #1 and #2, queued as #10, on the trunk; `ci` fails on its bottom's head. */
const failingBottom = (s: State) => {
  s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
  s.required = ["ci"];
  s.checks.set("ci", "Passed");
  s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
};

describe("getting_ready, through the adapter and the stack's run", () => {
  it.effect("aStackSLowerLayerIsFixedOffTheLaneAndTheLayerAboveGoesOntoIt", () => {
    const run = ready(failingBottom);
    const before = run.gh.state.head(pr(1));
    return Effect.provide(
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 60);
        expect(run.rebase.fixes).toEqual([["ci"]]);
        // Getting ready's fix and the layer above, moved together: the fix unforced.
        const [first] = stackGitHubOf(run).moves;
        expect(first?.[0]).toEqual(["pr-1", `${before}-f1`, false]);
        expect(first?.[1]?.[0]).toBe("pr-2");
        for (const n of [1, 2]) expect(yield* run.kinds(pr(n))).toContain("published");
        expect(run.merged()).toEqual([1, 2]);
      }),
      run.layer,
    );
  });

  // Unlike the Rust, on purpose: its restack that failed after the fix left the fix on the
  // bottom's branch, for the lane to rebase the layer above onto. Here no branch moves before
  // every layer is ready: the fix is dropped with the run, and the stack is left to the lane at
  // the heads it had, which the lane rebases, as the Rust's did.
  it.effect(
    "aRestackThatFailsAfterTheFixLeavesTheStackToTheLane, differing from the Rust on purpose",
    () => {
      const run = ready(failingBottom);
      const before = run.gh.state.head(pr(1));
      runnerOf(run).restackFails = "the agent broke";
      // The agent works again for the lane's own fix.
      run.at(5 * MIN, () => {
        runnerOf(run).restackFails = undefined;
      });
      return Effect.provide(
        Effect.gen(function* () {
          yield* wake;
          yield* until(run, 60);
          const left = yield* run.messages(pr(1), "prep-left");
          expect(left.some((m) => m.includes("restacking after it"))).toBe(true);
          // Nothing of getting ready's fix moved: the first move is the lane's.
          const [first] = stackGitHubOf(run).moves;
          expect(first?.[0]?.[0]).toBe("pr-1");
          expect(first?.[0]?.[1]).not.toBe(`${before}-f1`);
          expect(run.rebase.fixes, "getting ready's, dropped").toHaveLength(1);
          expect(run.merged()).toEqual([1, 2]);
        }),
        run.layer,
      );
    },
  );

  it.effect("aPushToTheLayerAboveWhileAFixRunsStopsItsPush", () => {
    const run = ready(failingBottom);
    const before = run.gh.state.head(pr(1));
    run.rebase.delay = Duration.minutes(5);
    // After the layer above's own run began on its head, before the one update of the branches: the
    // update's lease, from the heads the run read, is what refuses it.
    run.at(6 * MIN, (s) => s.push(pr(2), "pr-2-pushed"));
    return Effect.provide(
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 14);
        // The fix's run ended with the layer above pushed to: nothing of it moved. The new head
        // above is the next job's to take.
        expect(run.rebase.fixes.length).toBeGreaterThanOrEqual(1);
        expect(stackGitHubOf(run).moves.some((m) => m[0]?.[1] === `${before}-f1`)).toBe(false);
        expect(yield* run.messages(pr(1), "published")).not.toContain(`${before}-f1`);
      }),
      run.layer,
    );
  });

  it.effect("aRebaseThatRunsOutOfTimeMergesTheTrunkInInstead", () => {
    const run = ready((s) => {
      s.addPr(pr(1));
      s.required = ["ci"];
      s.checks.set("ci", "Passed");
      s.pr(pr(1)).conflicting = true;
    });
    run.rebase.resolvable = true;
    runnerOf(run).timesOut = true;
    return Effect.provide(
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 120);
        // Getting ready's rebase, out of time, then its merge of the trunk instead.
        expect(runnerOf(run).began()).toBeGreaterThanOrEqual(2);
        expect(yield* run.kinds(pr(1))).not.toContain("ejected");
        expect(run.merged()).toEqual([1]);
      }),
      run.layer,
    );
  });
});

describe("a job beside the lane and the fair-use count of its runs", () => {
  const conflicting = (s: State) => {
    s.addPr(pr(1));
    s.required = ["ci"];
    s.checks.set("ci", "Passed");
    s.pr(pr(1)).conflicting = true;
  };
  const recording = (run: Run) => {
    const told = {
      started: [] as Array<string>,
      ended: [] as Array<string>,
      refused: [] as Array<string>,
    };
    run.billing = {
      gate: () => Effect.succeedNone,
      queued: () => Effect.void,
      jobStarted: (_, run) => Effect.sync(() => void told.started.push(run)),
      jobEnded: (_, run) => Effect.sync(() => void told.ended.push(run)),
      jobRefused: (_, run) => Effect.sync(() => void told.refused.push(run)),
    };
    return told;
  };

  it.effect("is counted as its run is asked of the runner, as the lane's are", () => {
    const run = ready(conflicting);
    run.rebase.resolvable = true;
    const told = recording(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 30);
        expect(run.merged()).toEqual([1]);
        // The first run asked is getting ready's rebase: the PR waits off the lane for it.
        expect(told.started[0]).toMatch(/^R\/main\/1\/\d+\/0 q\/1\/\d+\/0$/);
        expect(told.ended).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("whose start the runner refuses for now has that run's count taken back", () => {
    const run = ready(conflicting);
    run.rebase.resolvable = true;
    run.rebase.refuse = "transient";
    run.at(2 * MIN, () => {
      run.rebase.refuse = undefined;
    });
    const told = recording(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 30);
        expect(told.started[0]).toMatch(/^R\/main\/1\/\d+\/0 q\/1\/\d+\/0$/);
        // Taken back as a refused run, on the runner's answer, not as a run not run.
        expect(told.refused).toContain(told.started[0]);
        expect(told.refused.every((k) => told.started.includes(k))).toBe(true);
        expect(told.ended).toEqual([]);
        expect(run.merged()).toEqual([1]);
      }),
      run.layer,
    );
  });
});
