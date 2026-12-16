import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { FAILED, Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("an unread layer that the snapshot already shows unstacked", () => {
  it.effect("doesNotAutomaticallyRequeueThePrWhoseIndividualReadFailed", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1)], [pr(1)]);
        s.addPr(pr(2));
        s.pr(pr(2)).labels = [FAILED];
        s.push(pr(2), "pr-2-v2");
        // The stack endpoint still lists the layer the snapshot shows unstacked.
        s.staleStacks.set(pr(10), [[pr(1), pr(2)], 1_000_000]);
      }),
    );
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "pullRequest" && args[1] === 2) run.gh.state.failNext.push(name);
      });
    return Effect.provide(
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const queue = yield* QueueStore;
        yield* store.transaction(store.setLabelHead(pr(2), `retry-checks:${FAILED}`, "pr-2-v0"));
        expect((yield* run.tryTick())._tag).toBe("Success");
        expect(yield* run.kinds(pr(2))).not.toContain("requeued");
        expect((yield* queue.labelEffects).filter((e) => e.pr === 2)).toEqual([]);
        expect(run.labels(pr(2))).toEqual([FAILED]);
      }),
      run.layer,
    );
  });
});
