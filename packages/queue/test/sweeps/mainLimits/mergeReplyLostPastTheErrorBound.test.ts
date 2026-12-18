// Main's own fault, pinned as an expected failure until it is fixed: a merge whose reply GitHub
// lost, past `JOB_ERRORS_FOR`, is ejected though it merged.
// A fix would have to read whether the PR merged at its head before ejecting it at the error bound,
// and record the merge.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

describe("mergeReplyLost when failingSince is already past JOB_ERRORS_FOR", () => {
  it.effect.fails("doesNotEjectAMergedPrThroughWaitingEject", () => {
    // On the lane: with getting ready on, PR 1 is held beside the lane, its checks pending, and
    // this eject is not reached.
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addPr(pr(1));
        s.checks = new Map([["ci", "Pending"]]);
      }),
    );
    let failedCheckOnce = false;
    let mergedOnce = false;
    let failedPrOnce = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "checks" && !failedCheckOnce) {
          failedCheckOnce = true;
          run.gh.state.failNext.push("checks");
        }
        if (name === "merge" && args[1] === 1) mergedOnce = true;
        if (mergedOnce && !failedPrOnce && name === "pullRequest" && args[1] === 1) {
          failedPrOnce = true;
          run.gh.state.failNext.push("pullRequest");
        }
      });
    run.at(35 * MIN, (s) => {
      s.checks = new Map([["ci", "Passed"]]);
      s.mergeFails = Option.some("after");
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(run.exits(), (es) => es.some(([n]) => n === 1)),
          500,
        );
        yield* run.quiet(50);
        const exits1 = (yield* run.exits()).filter(([n]) => n === 1);
        expect(exits1.map(([, o]) => o)).toEqual(["merged"]);
      }),
      run.layer,
    );
  });
});
