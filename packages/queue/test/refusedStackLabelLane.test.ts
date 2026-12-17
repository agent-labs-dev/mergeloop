import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("a stack waiting for its layer's trigger", () => {
  it.effect("letsTheNextPrMergeWhenGitHubKeepsRefusingTheLayerLabel", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1)]);
        s.addPr(pr(3));
        s.failingAlways = ["addLabel"];
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        let alarms = 0;
        yield* run.alarms(() => alarms++ >= 100, 110);
        expect(run.merged()).toContain(3);
      }),
      run.layer,
    );
  });
});
