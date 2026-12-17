// Main's own fault, pinned as an expected failure: a merge its screening withholds every time (the
// PR's reads a moment apart disagree each time) is screened for ever, holding its lane.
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

describe("a merge withheld every time", () => {
  // The merge's screening withholds it every time (each read of the PR shows its review threads
  // other than the one before): each is the run's failure, and at `JOB_ERRORS_FOR` it is ejected
  // saying so. The PR behind it merges then.
  // Main's own, a follow-up: a merge its screening withholds every time is screened for ever.
  it.effect.fails("aMergeWithheldEveryTimeIsEjectedAtTheErrorBound", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addPr(pr(3));
      }),
    );
    // Each try runs the job again from its start, as the Rust's does: a rebase each time.
    run.rebase.custom = (job) => {
      run.rebase.rebases = 0;
      return { result: run.rebase.rebase(job, "resolve") };
    };
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "pullRequest" && args[1] === 1) {
          const p = run.gh.state.pr(pr(1));
          p.unresolvedThreads = p.unresolvedThreads === 0 ? 1 : 0;
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => run.gh.state.merged.includes(3), 2_000);
        expect((yield* run.messages(pr(1), "ejected")).join()).toContain("withheld its merge");
        expect(run.merged()).toEqual([3]);
      }),
      run.layer,
    );
  });
});
