import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

describe("a merged layer whose PR state and pull ref both lag", () => {
  for (const pending of [false, true]) {
    it.effect(`retains the layer until its merge can be confirmed (pending=${pending})`, () => {
      const run = Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1, 2]);
          if (pending) s.mergePending = 1;
        }),
      );
      run.onCall = (_, name) =>
        Effect.sync(() => {
          if (name !== (pending ? "mergeStatus" : "merge")) return;
          const s = run.gh.state;
          // The merge has not run yet: freeze the PR as OPEN. Both this GraphQL
          // read and refs/pull/1/head still expose its pre-publish head, while
          // REST /pulls/1 will report the merge at its published head.
          s.freezePull(1, 1);
          s.stale.set(1, ["pr-1-v0", 1]);
          s.stalePullRefs.set(1, ["pr-1-v0", 1]);
        });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(run.merged()).toEqual([1, 2]);
          run.onCall = undefined;
          for (let i = 0; i < 3; i++) {
            yield* TestClock.adjust(60_000);
            yield* run.tick();
          }
          expect((yield* run.exits()).map(([n, outcome]) => [n, outcome]).sort()).toEqual([
            [1, "merged"],
            [2, "merged"],
          ]);
          expect(run.labels(1)).not.toContain(TRIGGER);
          expect(run.commentsOn(1).at(-1)).toMatch(/^Merged as /);
        }),
        run.layer,
      );
    });
  }
});
