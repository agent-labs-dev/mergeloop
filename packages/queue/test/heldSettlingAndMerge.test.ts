// What a tick holds out, or a check sets aside, it does not act on through the merges it sees
// through: a settling layer set aside waits unconfirmed, and a merge whose PR is held waits, up to
// `JOB_ERRORS_FOR`. Each goes on once nothing holds it.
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

const mergedExits = (run: Run, n: number) =>
  Effect.map(run.exits(), (exits) => exits.filter(([m, o]) => m === n && o === "merged").length);

describe("a settling layer set aside", () => {
  // The stack merged, its lower layer's merge not yet confirmed. Its exit, when confirmed, would be
  // a second of its enqueue (a defect): the tick sets it aside and goes on, the layer unconfirmed;
  // once the defect is gone it is finalized.
  it.effect("waitsUnconfirmedAndTheTickGoesOn", () => {
    const run = Run.new(new Fake((s) => s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)])));
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name !== "merge") return;
        run.onCall = undefined;
        for (let i = 0; i < 2; i++) run.gh.state.failNext.push("mergeState");
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([1, 2]);
        expect(yield* mergedExits(run, 1)).toBe(0);
        run.defect.open = (n) => n !== 1;
        // Once GitHub confirms the merge, the ending is set aside, tick after tick.
        for (let i = 0; i < 4; i++) {
          yield* TestClock.adjust(Duration.minutes(1));
          expect((yield* run.tryTick())._tag).toBe("Success");
          expect(yield* mergedExits(run, 1)).toBe(0);
        }
        expect(yield* run.kinds(pr(1))).toContain("set-aside");
        run.defect.open = undefined;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        expect(yield* mergedExits(run, 1)).toBe(1);
      }),
      run.layer,
    );
  });
});

describe("a merge whose PR the tick holds out", () => {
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
  it.effect("waitsAsItIsWhileHeldAndIsSeenThroughOnceRead", () => {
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
