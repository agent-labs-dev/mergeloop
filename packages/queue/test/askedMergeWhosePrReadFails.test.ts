// A merge asked, its run lost, whose PR's own read then fails: it waits as it is, asking nothing
// again, and is seen through once its PR reads again within `JOB_ERRORS_FOR`.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("a merge asked whose PR cannot be read", () => {
  /** The merge asked of PR 1, its run lost (a restart), GitHub merging it meanwhile or not. */
  const asked = (run: Run, hang: "merged" | "pending") =>
    Effect.gen(function* () {
      run.gh.state.mergeHangs = Option.some(hang);
      expect(yield* run.tick()).toBe("cut");
      yield* seed((yield* QueueStore).deleteRun("main"));
      expect(Option.isSome((yield* (yield* RepoStore).loadLane("main")).merging)).toBe(true);
      // Its own read fails; its label history reads as ever.
      run.gh.state.failingAlways = ["pullRequest"];
    });

  /** Ticks a minute apart until `minutes` have passed. */
  const ticks = (run: Run, minutes: number) =>
    Effect.gen(function* () {
      for (let i = 0; i < minutes; i++) {
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tryTick();
      }
    });

  // Read right again within the bound, it goes on as the Rust's `resume_merge` does.
  it.effect("waitsAsItIsAndIsSeenThroughOnceRead", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    return Effect.provide(
      Effect.gen(function* () {
        yield* asked(run, "pending");
        const asks = run.gh.writes("merge").length;
        const before = yield* (yield* RepoStore).loadLane("main");
        yield* ticks(run, 2);
        expect(run.gh.writes("merge").length).toBe(asks);
        expect(yield* (yield* RepoStore).loadLane("main")).toEqual(before);
        run.gh.state.failingAlways = [];
        yield* ticks(run, 1);
        expect(run.merged()).toEqual([1]);
      }),
      run.layer,
    );
  });
});
