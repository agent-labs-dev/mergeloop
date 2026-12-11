import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

// After a stack's merge, each other layer ends confirmed merged and finalized, or confirmed not
// merged and left labelled. One no read confirms either way is kept, and each tick asks again: no
// clock decides it.
describe("a merged stack's layers no read confirms yet", () => {
  it.effect("keep a merged layer through the ticks its reads disagree, then finalize it", () => {
    const run = Run.new(new Fake((s) => s.addStack(10, [1, 2], [1, 2])));
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name !== "merge") return;
        // The PR read and the pull ref both still show the head before the publish, for several
        // reads: only the PR read's MERGED disagrees with REST's "not merged at that head".
        run.gh.state.stale.set(1, ["pr-1-v0", 4]);
        run.gh.state.stalePullRefs.set(1, ["pr-1-v0", 4]);
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.merged()).toEqual([1, 2]);
        const mergedExit = (n: number) =>
          Effect.map(run.exits(), (exits) =>
            exits.some(([pr, outcome]) => pr === n && outcome === "merged"),
          );
        let ticks = 0;
        while (!(yield* mergedExit(1))) {
          expect(run.labels(1)).toContain(TRIGGER);
          ticks += 1;
          expect(ticks).toBeLessThan(10);
          yield* run.tick();
        }
        expect(ticks).toBeGreaterThan(1);
        expect(run.labels(1)).not.toContain(TRIGGER);
        expect(run.commentsOn(1).at(-1)).toMatch(/^Merged as /);
        expect(yield* mergedExit(2)).toBe(true);
      }),
      run.layer,
    );
  });

  it.effect(
    "hold a detached open layer out of the queue until its reads agree, then let it go",
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1, 2]);
          s.mergePending = 1;
        }),
      );
      run.onCall = (_, name) =>
        Effect.sync(() => {
          if (name !== "mergeStatus") return;
          const s = run.gh.state;
          if (s.stacks.get(10)?.length === 1) return;
          // The author takes the lower layer out of the stack; its pull ref lags for a few reads.
          s.stacks.set(10, [2]);
          s.pr(1).stack = Option.none();
          s.pr(2).baseRefName = "main";
          s.stalePullRefs.set(1, ["pr-1-old", 3]);
        });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tryTick();
          expect(run.merged()).toEqual([2]);
          // While its pull ref disagrees with the PR read, the layer is neither finalized nor
          // queued: once they agree it is let go, labelled, and the queue takes it as its own unit.
          const taken = () =>
            Effect.gen(function* () {
              const lane = Option.getOrElse(
                yield* run.laneInto("main"),
                (): ReadonlyArray<number> => [],
              );
              return lane.includes(1) || (yield* run.exits()).some(([n]) => n === 1);
            });
          let ticks = 0;
          while (!(yield* taken())) {
            expect(run.labels(1)).toContain(TRIGGER);
            ticks += 1;
            expect(ticks).toBeLessThan(10);
            yield* run.tick();
          }
          expect(ticks).toBeGreaterThanOrEqual(3);
          expect(run.merged()).toEqual([2, 1]);
        }),
        run.layer,
      );
    },
  );
});
