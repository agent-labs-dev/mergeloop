import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { FAILED, Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("a held stack's automatic retry", () => {
  it.effect("doesNotRequeueALayerHeldByTwoConflictingUnits", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1)]);
        s.addStack(pr(20), [pr(3)], [pr(3)]);
        s.staleStacks.set(pr(20), [[pr(2), pr(3)], 1_000_000]);
        s.pr(pr(2)).labels = [FAILED];
        s.push(pr(2), "pr-2-v2");
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* store.transaction(store.setLabelHead(pr(2), `retry-checks:${FAILED}`, "pr-2-v0"));
        expect((yield* run.tryTick())._tag).toBe("Success");
        expect(run.labels(pr(2))).toEqual([FAILED]);
        expect(yield* run.kinds(pr(2))).not.toContain("requeued");
      }),
      run.layer,
    );
  });

  it.effect("leavesTheFailedLayerAloneWhenTheStackCannotBeRead", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1)]);
        s.pr(pr(2)).labels = [FAILED];
        s.push(pr(2), "pr-2-v2");
      }),
    );
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "stackLayers") run.gh.state.failNext.push(name);
      });
    return Effect.provide(
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* store.transaction(store.setLabelHead(pr(2), `retry-checks:${FAILED}`, "pr-2-v0"));
        expect((yield* run.tryTick())._tag).toBe("Success");
        expect(run.labels(pr(2))).toEqual([FAILED]);
        expect(yield* run.kinds(pr(2))).not.toContain("requeued");
      }),
      run.layer,
    );
  });
});
