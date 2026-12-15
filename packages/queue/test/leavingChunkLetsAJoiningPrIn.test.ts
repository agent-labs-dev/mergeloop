// More leavers than one sync lets go, among them a stack's entry holding a layer that now joins
// on its own: that entry leaves in this sync, so its layer joins in it too, never a sync later.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { DEQUEUE_CHUNK } from "../src/Loop.ts";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("a sync with more leavers than its share", () => {
  it.effect("letsTheEntryHoldingAJoiningPrGoFirst", () => {
    const run = Run.new(
      new Fake((s) => {
        for (let i = 1; i <= DEQUEUE_CHUNK; i++) s.addPr(pr(i));
        s.addStack(pr(20), [pr(11), pr(12)], [pr(11), pr(12)]);
      }),
    );
    run.review = { hold: () => Effect.succeedSome({ kind: "reviewing" } as const) };
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        const store = yield* RepoStore;
        const inLane = Effect.map(store.loadLane("main"), (l) => l.entries.map((e) => e.number));
        yield* q.wake;
        yield* run.quiet(100);
        expect((yield* inLane).toSorted((a, b) => a - b)).toEqual([
          ...Array.from({ length: DEQUEUE_CHUNK }, (_, i) => i + 1),
          20,
        ]);
        // Every PR but 11 unlabeled; 11 leaves its stack and joins on its own.
        for (let i = 1; i <= DEQUEUE_CHUNK; i++) run.gh.state.pr(pr(i)).labels = [];
        run.gh.state.pr(pr(12)).labels = [];
        run.gh.state.stacks.set(pr(20), [pr(12)]);
        run.gh.state.pr(pr(11)).stack = Option.none();
        run.gh.state.pr(pr(11)).baseRefName = "main";
        yield* TestClock.adjust(Duration.minutes(2));
        yield* q.wake;
        yield* q.step();
        const after = yield* inLane;
        expect(after).toContain(11);
        expect(after).not.toContain(20);
      }),
      run.layer,
    );
  });
});
