// Main's own fault, pinned as an expected failure until it is fixed: a merge asked for a PR that
// then cannot be read holds its lane.
// A fix would have to see the asked merge through apart from the lane, so the healthy PR behind it
// merges.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake, TRIGGER } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("a resumed merge whose PR remains unread", () => {
  it.effect.fails("letsTheHealthyPrBehindItMergeWhileKeepingTheUnreadPrUntouched", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    let refused = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name !== "merge" || refused) return;
        refused = true;
        // A transient merge request failure leaves the committed intent behind;
        // subsequent reads of this PR are permanently unusable.
        run.gh.state.failNext.push("merge");
        run.gh.state.miscounted.set(1, 1_000_000);
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tryTick();
        expect(refused).toBe(true);
        expect(Option.isNone(yield* (yield* QueueStore).run("main"))).toBe(true);
        const before = yield* (yield* RepoStore).loadLane("main");
        expect(Option.isSome(before.merging)).toBe(true);
        run.gh.state.addPr(pr(3));
        expect(run.labels(pr(3))).toContain(TRIGGER);
        yield* run.webhook();
        let alarms = 0;
        yield* run.alarms(() => alarms++ >= 600 || run.merged().includes(pr(3)), 610);
        expect(run.merged()).toContain(3);
        expect(run.merged()).not.toContain(1);
        expect(
          (yield* (yield* RepoStore).loadLane("main")).entries.find((e) => e.number === 1),
        ).toEqual(before.entries.find((e) => e.number === 1));
      }),
      run.layer,
    );
  });
});
