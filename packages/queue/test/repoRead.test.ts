// What each read of the repo saw, recorded through `RepoStatus` as the Rust's `read_repo` records
// it (`set_repo_read`): its visibility and the settings it runs with, at every read; a failure to
// record it said, the tick's outcome as it was.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("what a read of the repo saw", () => {
  it.effect("is recorded at each tick: made private, then public, each at the next", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tryTick();
        // One record a read: the tick's, and a step's that reads the repo again.
        expect(run.repoReads.length).toBeGreaterThan(0);
        expect(new Set(run.repoReads.map((r) => JSON.stringify(r)))).toEqual(
          new Set([JSON.stringify({ isPrivate: false, label: TRIGGER })]),
        );
        run.gh.state.private = true;
        yield* run.tryTick();
        expect(run.repoReads.at(-1)).toEqual({ isPrivate: true, label: TRIGGER });
        run.gh.state.private = false;
        yield* run.tryTick();
        expect(run.repoReads.at(-1)).toEqual({ isPrivate: false, label: TRIGGER });
      }),
      run.layer,
    );
  });

  it.effect("failing to record it leaves the tick's outcome as it was", () =>
    Effect.gen(function* () {
      const outcomes: Array<unknown> = [];
      for (const fails of [false, true]) {
        const run = Run.new(
          new Fake((s) => {
            s.addPr(pr(1));
            s.addPr(pr(2));
          }),
        );
        run.repoReadFails = fails;
        yield* Effect.provide(
          Effect.gen(function* () {
            yield* run.drain();
            outcomes.push({ merged: run.merged(), exits: yield* run.exits() });
          }),
          run.layer,
        );
        expect(run.repoReads.length > 0, `${fails}`).toBe(!fails);
      }
      expect(outcomes[1]).toEqual(outcomes[0]);
      expect((outcomes[0] as { merged: unknown }).merged).toEqual([1, 2]);
    }),
  );
});
