import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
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
});
