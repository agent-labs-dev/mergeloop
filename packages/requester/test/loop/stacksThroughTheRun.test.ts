// A stack through the queue's own loop, the requester's adapter and the stack's run together: the
// loop asks the rebase, the run asks the runner one layer at a time, the scripted runner delivers
// each layer as the script's rebase of the whole stack would have it, and a fake of GitHub's refs
// holds the restack refs and moves the branches together, each leased on its head (`scriptedRunner`).
// The loop's own stack tests run the same way in the `loop` project; these are the paths of a
// stack's run they do not reach, each named as the Rust's loop tests name them where one does.
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Fake, type State } from "../../../queue/test/support/FakeGitHub.ts";
import { jobsThrough, Run } from "../../../queue/test/support/Run.ts";
import { JOB_WAIT_MS } from "../../src/adapter.ts";
import { runnerOf, scriptedJobs, stackGitHubOf } from "./scriptedRunner.ts";

const MIN = 60_000;
const pr = (n: number) => n as PrNumber;

beforeAll(() => {
  jobsThrough.current = scriptedJobs;
});
afterAll(() => {
  jobsThrough.current = undefined;
});

/** A stack of #1 and #2, queued as #10, both behind the trunk, which wants `ci`. */
const stack = (s: State) => {
  s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
  s.required = ["ci"];
  s.behind = [s.head(pr(1)), s.head(pr(2))];
};

/** Runs the loop until `minutes` in. */
const until = (run: Run, minutes: number) =>
  run.alarms(
    Effect.map(Clock.currentTimeMillis, (t) => t >= minutes * MIN),
    5_000,
  );
const wake = Effect.flatMap(Queue, (q) => q.wake);

/** The moves of the stack's branches GitHub made, and the restack refs it still holds. */
const github = (run: Run) => {
  const g = stackGitHubOf(run);
  return { moves: g.moves, refs: [...g.refs.keys()] };
};

describe("a stack through the queue's loop, the adapter and the stack's run", () => {
  // `labeling_one_layer_queues_its_stack_which_merges_all_at_once`, the run's part: one runner job
  // per layer, every branch moved in one update, the refs gone, then the stack's checks.
  it.effect("is rebased a layer at a time, its branches moved at once, and merges", () => {
    const run = Run.new(new Fake(stack));
    return Effect.provide(
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 30);
        expect(runnerOf(run).began()).toBe(2);
        expect(github(run)).toEqual({
          moves: [
            [
              ["pr-1", "pr-1-r1", true],
              ["pr-2", "pr-2-r1", true],
            ],
          ],
          refs: [],
        });
        expect(yield* run.kinds(pr(2))).toEqual(["enqueued", "rebasing", "published", "merged"]);
        expect(run.merged()).toEqual([1, 2]);
      }),
      run.layer,
    );
  });

  // `a_stacks_failure_goes_back_off_the_lane_on_the_layer_that_failed`, the lane's part.
  it.effect("a layer that fails ejects the stack, nothing moved, no ref left", () => {
    const run = Run.new(new Fake(stack));
    run.rebase.fail = "the agent broke";
    return Effect.provide(
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 30);
        expect(github(run)).toEqual({ moves: [], refs: [] });
        expect(yield* run.kinds(pr(1))).toContain("ejected");
        expect([run.gh.state.head(pr(1)), run.gh.state.head(pr(2))]).toEqual([
          "pr-1-v0",
          "pr-2-v0",
        ]);
        expect(run.merged()).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("a conflict the agent could not resolve ejects the stack, nothing moved", () => {
    // The lane's own agent at work: no getting ready takes the conflict off the lane.
    const run = Run.onTheLane(new Fake(stack));
    run.rebase.conflictsOn = [10];
    return Effect.provide(
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 30);
        expect(github(run)).toEqual({ moves: [], refs: [] });
        expect(yield* run.kinds(pr(2))).toContain("ejected");
        expect(run.merged()).toEqual([]);
      }),
      run.layer,
    );
  });

  // `a_rebase_that_runs_out_of_time_merges_the_trunk_in_instead`, for a stack's layer.
  it.effect("a layer's replay out of time is asked again as a merge, and the stack merges", () => {
    const run = Run.new(new Fake(stack));
    runnerOf(run).timesOut = true;
    return Effect.provide(
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 30);
        // Each layer's replay, then its merge: the bottom came as a merge, so the layer above may
        // merge too, and a merge moves its branch without force.
        expect(runnerOf(run).began()).toBe(4);
        expect(run.gh.state.made.get("pr-1-r1")?.parents).toEqual(["pr-1-v0", "trunk-0"]);
        expect(run.gh.state.made.get("pr-2-r1")?.parents).toEqual(["pr-2-v0", "pr-1-r1"]);
        expect(github(run)).toEqual({
          moves: [
            [
              ["pr-1", "pr-1-r1", false],
              ["pr-2", "pr-2-r1", false],
            ],
          ],
          refs: [],
        });
        expect(run.merged()).toEqual([1, 2]);
      }),
      run.layer,
    );
  });

  it.effect("a push to a layer while the stack is rebased moves nothing, and runs it again", () => {
    const run = Run.new(new Fake(stack));
    run.rebase.delay = Duration.minutes(10);
    return Effect.provide(
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 5);
        // The bottom layer runs; its author pushes to the top meanwhile.
        run.gh.state.push(pr(2), "pr-2-pushed");
        yield* until(run, 15);
        // The layer above was asked on its old head: the runner ran nothing, the run told the
        // queue the head moved, and the queue rebases the stack again from its new heads.
        expect(github(run).moves).toEqual([]);
        expect(yield* run.kinds(pr(2))).toEqual(["enqueued", "rebasing", "rebasing"]);
        yield* until(run, 90);
        expect(run.merged()).toEqual([1, 2]);
        expect(github(run).refs).toEqual([]);
      }),
      run.layer,
    );
  });

  // The deadline moves only once a layer is taken: a bottom layer the runner never takes leaves
  // the queue's deadline where the job's start set it, and the queue gives the job up there.
  it.effect("a bottom layer the runner never takes reaches the queue's deadline", () => {
    const run = Run.new(new Fake(stack));
    runnerOf(run).hold("rollsBack", 1_000);
    return Effect.provide(
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, JOB_WAIT_MS / MIN + 15);
        expect(run.rebase.cancelled).toContain("R/main/10/1/0");
        expect(github(run)).toEqual({ moves: [], refs: [] });
        expect(run.merged()).toEqual([]);
      }),
      run.layer,
    );
  });

  // The queue ends a running job only at its deadline: the run is cancelled mid-layer.
  it.effect("a layer past the queue's deadline cancels the run: nothing moved, no ref left", () => {
    const run = Run.new(new Fake(stack));
    run.rebase.delay = Duration.minutes(300);
    return Effect.provide(
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, JOB_WAIT_MS / MIN + 5);
        expect(run.rebase.cancelled).toContain("R/main/10/1/0");
        expect(github(run)).toEqual({ moves: [], refs: [] });
        expect([run.gh.state.head(pr(1)), run.gh.state.head(pr(2))]).toEqual([
          "pr-1-v0",
          "pr-2-v0",
        ]);
        expect(run.merged()).toEqual([]);
      }),
      run.layer,
    );
  });
});

// A failed check on a stack's layer, fixed in the lane through the adapter and the stack's run: the
// fix only created, the layer above restacked onto it, every branch moved by one update.
describe("a stack's failed check fixed in the lane, through the adapter and the stack's run", () => {
  /** `ci` fails on the bottom's first rebase; the stack is queued as #10. */
  const failingBottom = (s: State) => {
    s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
    s.required = ["ci"];
    s.behind = [s.head(pr(1)), s.head(pr(2))];
    s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
  };

  it.effect(
    "the fix and the layer above move together, the fix unforced, and the stack merges",
    () => {
      // The lane's own fix: no getting ready takes the failure off the lane.
      const run = Run.onTheLane(new Fake(failingBottom));
      return Effect.provide(
        Effect.gen(function* () {
          yield* wake;
          yield* until(run, 60);
          expect(run.rebase.fixes).toEqual([["ci"]]);
          // The rebase's update, then the fix's: pr-1 by its fix, unforced; pr-2 onto it, forced.
          expect(github(run).moves.at(-1)).toEqual([
            ["pr-1", "pr-1-r1-f1", false],
            ["pr-2", "pr-2-r1-s1", true],
          ]);
          expect([github(run).refs, run.merged()]).toEqual([[], [1, 2]]);
        }),
        run.layer,
      );
    },
  );

  // Differs from the Rust on purpose: its `a_restack_that_fails_after_the_fix_leaves_the_stack_to_the_lane`
  // kept the fix on the bottom's branch for the lane to rebase onto. Here no branch moves before
  // every layer is ready: the fix is dropped, and the lane ejects the stack, the fix having failed.
  it.effect(
    "a restack that fails after the fix drops the fix and ejects, differing from the Rust on purpose",
    () => {
      // The lane's own fix: no getting ready takes the failure off the lane.
      const run = Run.onTheLane(new Fake(failingBottom));
      runnerOf(run).restackFails = "the agent broke";
      return Effect.provide(
        Effect.gen(function* () {
          yield* wake;
          yield* until(run, 60);
          expect(run.rebase.fixes).toEqual([["ci"]]);
          // Only the rebase's update: the fix never reached its branch.
          expect(github(run).moves).toHaveLength(1);
          expect([run.gh.state.head(pr(1)), run.gh.state.head(pr(2))]).toEqual([
            "pr-1-r1",
            "pr-2-r1",
          ]);
          expect(github(run).refs).toEqual([]);
          expect(yield* run.kinds(pr(1))).toContain("ejected");
          expect(
            (yield* run.messages(pr(1), "ejected")).some((m) =>
              m.includes("restacking after it: #2: the agent broke"),
            ),
          ).toBe(true);
          expect(run.merged()).toEqual([]);
        }),
        run.layer,
      );
    },
  );

  // The Rust's `recheck` restacked the layers above onto the re-check's commit, as the run does
  // here, and the queue's script.
  it.effect(
    "a layer the agent gave up on is re-checked, the layer above restacked onto it, and merges",
    () => {
      // The lane's own fix: no getting ready takes the failure off the lane.
      const run = Run.onTheLane(new Fake(failingBottom));
      run.rebase.fixGivesUp = "the agent gave up: a flaky test";
      run.rebase.recheckPasses = true;
      return Effect.provide(
        Effect.gen(function* () {
          yield* wake;
          yield* until(run, 60);
          expect(github(run).moves.at(-1)).toEqual([
            ["pr-1", "pr-1-r1-c", false],
            ["pr-2", "pr-2-r1-s1", true],
          ]);
          expect(run.merged()).toEqual([1, 2]);
        }),
        run.layer,
      );
    },
  );
});
