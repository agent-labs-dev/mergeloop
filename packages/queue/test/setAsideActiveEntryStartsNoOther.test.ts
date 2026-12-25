// A lane's active entry set aside for a tick (its run gone after a failure within the bound, then a
// label write GitHub refuses) leaves the lane as it is: the tick starts no other entry, so a lane
// never has two active and the PR behind never runs ahead. As the Rust's, which picks from the
// whole lane (`queue.rs`, `tick_lane`).
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { type Env, Run } from "./support/Run.ts";

const MIN = 60_000;
const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

describe("a lane whose active entry is set aside for a tick", () => {
  it.effect("startsNoOtherEntry", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], [1, 2]);
        s.addPr(3);
      }),
    );
    // The first read of the job fails: the run goes, the stack stays the lane's active entry.
    run.gh.state.outage = 1;
    return against(
      run,
      Effect.gen(function* () {
        expect(Result.isFailure(yield* run.tryTick())).toBe(true);
        expect(yield* run.lane()).toEqual([
          [10, "Active"],
          [3, "Waiting"],
        ]);
        // A person takes the trigger off #2, and GitHub refuses the queue's removal from #1.
        run.gh.state.pr(2).labels = [];
        run.gh.state.failNext = ["removeLabel"];
        yield* TestClock.adjust(MIN);
        expect(Result.isSuccess(yield* run.tryTick())).toBe(true);
        // #3 waits its turn: it neither starts nor merges ahead of the stack.
        expect(yield* run.lane()).toEqual([
          [10, "Active"],
          [3, "Waiting"],
        ]);
        expect(yield* run.kinds(3)).toEqual(["enqueued"]);
      }),
    );
  });
});
