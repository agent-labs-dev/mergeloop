import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("an unread layer absent from the labeled snapshot", () => {
  it.effect("letsTheHealthyPrMergeWhileTheLayersReadDoesNotAddUp", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1)]);
        s.addPr(pr(3));
        s.miscounted.set(pr(2), 1_000_000);
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        // A previous valid read of the layer stored its count before this outage.
        yield* (yield* RepoStore).transaction((yield* QueueStore).sawLabels([[2, 0]], 0));
        yield* run.webhook();
        let alarms = 0;
        yield* run.alarms(() => alarms++ >= 100, 110);
        expect(run.merged()).toContain(3);
      }),
      run.layer,
    );
  });

  it.effect("keepsItsStackAsItWasUntilTheLayersReadAddsUp", () => {
    const run = Run.new(new Fake((s) => s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)])));
    run.review = { hold: () => Effect.succeedSome({ kind: "reviewing" } as const) };
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        const store = yield* RepoStore;
        yield* q.wake;
        yield* run.quiet(100);
        const before = yield* store.loadLane("main");
        expect(before.entries).toHaveLength(1);
        run.gh.state.pr(pr(2)).labels = [];
        run.gh.state.miscounted.set(pr(2), 1_000_000);
        yield* TestClock.adjust(Duration.minutes(2));
        yield* q.wake;
        yield* run.quiet(100);
        expect(yield* store.loadLane("main")).toEqual(before);
        expect(run.labels(pr(1))).toContain(TRIGGER);
        expect(yield* run.kinds(pr(2))).not.toContain("dequeued");
      }),
      run.layer,
    );
  });
});
