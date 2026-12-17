// Main's own fault, pinned as an expected failure until it is fixed: a merge's last read of its
// stack's layers that disagrees with its run holds the run without a bound.
// A fix would have to bound the wait on a disagreeing read: hold the stack out of the run, so it
// leaves without being ejected.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("disagreeing stackLayers inside mayMerge", () => {
  it.effect.fails("holdsInsteadOfEjectingTheStack", () => {
    const run = Run.new(new Fake((s) => s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)])));
    let afterCommitMsgs = false;
    let armMayMerge = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "commitMessages") afterCommitMsgs = true;
        if (afterCommitMsgs && name === "branchRules" && args[1] === "main") {
          afterCommitMsgs = false;
          armMayMerge = true;
        }
        if (armMayMerge && name === "stackLayers") {
          armMayMerge = false;
          run.gh.state.staleStacks.set(pr(10), [[pr(1)], 1]);
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(run.exits(), (es) => es.some(([n]) => n === 1)),
          300,
        );
        expect(yield* run.kinds(pr(1))).not.toContain("ejected");
      }),
      run.layer,
    );
  });
});
