// Main's own fault, pinned as an expected failure: a stack whose listing disagrees with its run at
// every merge screening ("its stack changed") is screened for ever, holding its lane. Decided: it
// is ejected at the bound, saying its merge was withheld, as any other disagreement.
// To fix after the switch: count the consecutive withholds where two reads a moment apart disagree
// (review threads, heads, a stack's listing) on the run, a count any other outcome clears, on the
// job's path and a resumed merge's alike, and eject past its bound with "withheld its merge:
// <why>".
// The job's error clock is not it: a real push or hold seen at the merge, or an unrelated error,
// would eject honest PRs.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("disagreeing stackLayers inside mayMerge", () => {
  it.effect.fails("isEjectedAtTheBoundSayingItsMergeWasWithheld", () => {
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
        expect(yield* run.kinds(pr(1))).toContain("ejected");
        expect((yield* run.messages(pr(1), "ejected")).join()).toContain(
          "withheld its merge: its stack changed",
        );
      }),
      run.layer,
    );
  });
});
