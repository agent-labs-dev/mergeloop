// A stack whose listing disagrees with its run at every merge screening ("its stack changed"): the
// withheld merges count on the job's error clock as any other, and the stack is ejected at
// `JOB_ERRORS_FOR`, saying so. The Rust's merge reads no listing; its `reshaped` restarts the job
// at each pass, without a bound.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("disagreeing stackLayers inside mayMerge", () => {
  it.effect("isEjectedAtTheErrorBoundSayingItsMergeWasWithheld", () => {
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
