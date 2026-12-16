import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

describe("the two mutants that survived", () => {
  it.effect("killsN11_runningPrUnaffectedWhenUnrelatedStackNamesItDuringSyncWhileRunning", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addStack(pr(10), [pr(2)], [pr(2)]);
        s.checks = new Map([["ci", "Pending"]]);
      }),
    );
    run.at(1 * MIN, (s) => {
      s.staleStacks.set(pr(10), [[pr(2), pr(1)], 1_000_000]);
    });
    run.at(3 * MIN, (s) => {
      s.checks = new Map([["ci", "Passed"]]);
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => run.merged().includes(pr(1)), 200);
        const kinds1 = yield* run.kinds(pr(1));
        expect(run.merged()).toContain(1);
        expect(kinds1).not.toContain("commit-refused");
        expect(kinds1.filter((k) => k === "rebasing")).toHaveLength(1);
      }),
      run.layer,
    );
  });
});
