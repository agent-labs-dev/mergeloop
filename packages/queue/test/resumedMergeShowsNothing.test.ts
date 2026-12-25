// A resumed merge that ends without GitHub asked, failed before the ask (`MergeNotAsked`) or
// refused by a gate (`NotPorted`), shows GitHub nothing of its PRs the step held for after its
// commit (`askMerge`).
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { Loop, NotPorted } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";
import { against, gate } from "./support/reviewSeam.ts";

describe("a resumed merge that ends without GitHub asked shows GitHub nothing", () => {
  // A resumed merge already waited at its heads, and the gate decides on rows to commit at them
  // again: the merge fails before GitHub is asked, and the step shows GitHub nothing of the PR.
  it.effect("showsGitHubNothingWhenAResumedMergeFailsWithMergeNotAsked", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    g.knobs.always = 1;
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const [synced] = Lane.sync(Lane.emptyLane, [
          {
            number: 1 as PrNumber,
            priority: false,
            hold: Option.none(),
            summary: Lane.emptyPrSummary,
            layers: [],
            pin: Option.none(),
            labeled: [],
          },
        ]);
        yield* seed(
          store.transaction(
            Effect.gen(function* () {
              yield* store.record(1 as PrNumber, "enqueued", "added to the queue", 0);
              yield* store.saveLane("main", {
                ...Lane.activate(synced, 1 as PrNumber),
                merging: Option.some({
                  number: 1 as PrNumber,
                  prs: [1 as PrNumber],
                  top: 1 as PrNumber,
                  head: "pr-1-v0",
                  waited: "1@pr-1-v0",
                }),
              });
            }),
          ),
        );
        yield* TestClock.setTime(60_000);
        yield* run.tryTick();
        const lane = yield* store.loadLane("main");
        expect(Option.isNone(lane.merging)).toBe(true);
        expect(g.shown).toEqual([]);
      }),
    );
  });

  // A gate files a write for the stack's lower layer, then refuses its top: the resumed merge is
  // refused, and the step shows GitHub nothing of either layer.
  it.effect("showsGitHubNothingWhenAResumedMergeIsRefusedWithNotPorted", () => {
    const run = Run.new(new Fake((s) => s.addStack(20, [1, 2], [1, 2])));
    const shown: Array<number> = [];
    run.review = {
      hold: (_settings, _stacked, heads, _trunk, step) =>
        Effect.suspend(() => {
          const first = heads[0];
          if (first !== undefined) {
            step.decide(first[0], `${first[0]}@${first[1]}`);
            step.afterCommit(
              [first[0]],
              Effect.sync(() => void shown.push(first[0])),
            );
          }
          return Effect.fail(new NotPorted({ feature: "review", where: "layer 2" }));
        }),
    };
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const [synced] = Lane.sync(Lane.emptyLane, [
          {
            number: 20 as PrNumber,
            priority: false,
            hold: Option.none(),
            summary: Lane.emptyPrSummary,
            layers: [1 as PrNumber, 2 as PrNumber],
            pin: Option.none(),
            labeled: [1 as PrNumber, 2 as PrNumber],
          },
        ]);
        yield* seed(
          store.transaction(
            Effect.gen(function* () {
              yield* store.record(1 as PrNumber, "enqueued", "added to the queue", 0);
              yield* store.record(2 as PrNumber, "enqueued", "added to the queue", 0);
              yield* store.saveLane("main", {
                ...Lane.activate(synced, 20 as PrNumber),
                merging: Option.some({
                  number: 20 as PrNumber,
                  prs: [1 as PrNumber, 2 as PrNumber],
                  top: 2 as PrNumber,
                  head: "pr-2-v0",
                }),
              });
            }),
          ),
        );
        yield* TestClock.setTime(60_000);
        yield* run.tryTick();
        const lane = yield* store.loadLane("main");
        expect(Option.isNone(lane.merging)).toBe(true);
        expect(shown).toEqual([]);
      }),
    );
  });
});

describe("a resumed merge that waits for the gate's rows", () => {
  // The tick resumes the merge; the gate decides anew, on rows to commit: the tick commits them
  // and the next tick, at once, merges from them, on the same clock.
  it.effect("mergesAtOnceAfterTheTicksResumeWaited", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    const g = gate(run);
    g.knobs.freshAt = 1;
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const [synced] = Lane.sync(Lane.emptyLane, [
          {
            number: 1 as PrNumber,
            priority: false,
            hold: Option.none(),
            summary: Lane.emptyPrSummary,
            layers: [],
            pin: Option.none(),
            labeled: [],
          },
        ]);
        yield* seed(
          store.transaction(
            Effect.gen(function* () {
              yield* store.record(1 as PrNumber, "enqueued", "added to the queue", 0);
              yield* store.saveLane("main", {
                ...Lane.activate(synced, 1 as PrNumber),
                merging: Option.some({
                  number: 1 as PrNumber,
                  prs: [1 as PrNumber],
                  top: 1 as PrNumber,
                  head: "pr-1-v0",
                }),
              });
            }),
          ),
        );
        yield* TestClock.setTime(60_000);
        yield* seed(Effect.flatMap(QueueStore, (q) => q.armBy(Loop.TICK, 60_000)));
        yield* run.alarms(
          Effect.sync(() => run.merged().length > 0),
          50,
        );
        expect(run.merged()).toEqual([1]);
        const merged = (yield* store.events(Option.some(1 as PrNumber), 50)).find(
          (e) => e.kind === "merged",
        );
        expect(merged?.at, "merged by the tick right after the wait").toBe(
          new Date(60_000).toISOString(),
        );
      }),
    );
  });
});
