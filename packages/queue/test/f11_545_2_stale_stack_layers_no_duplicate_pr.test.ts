import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("F11-545-2: GraphQL snapshot vs REST stackLayers lag never fires one-entry commit check", () => {
  it.effect("defersConflictingUnitsWhenStaleStackLayersStillListsUnstackedPr", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(11));
        s.addStack(pr(20), [pr(12)], [pr(12)]);
        // REST GET /stacks/20 lags behind the unstack and still lists [11, 12].
        s.staleStacks.set(pr(20), [[pr(11), pr(12)], 1]);
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const res = yield* run.tryTick();
        expect(res._tag).toBe("Success");
      }),
      run.layer,
    );
  });
});
