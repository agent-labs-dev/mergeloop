// Main's own fault, pinned as an expected failure until it is fixed: a PR whose reads keep failing
// has its job tried, and said, without a bound until `JOB_ERRORS_FOR`.
// A fix would have to space a failing job's tries so the sandbox rebases it a bounded number of
// times before the bound.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("a persistent per-PR read failure after rebase", () => {
  it.effect.fails("doesNotLaunchUnboundedSandboxRebasesEveryPoll", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    run.rebase.custom = (job) => {
      run.rebase.rebases = 0;
      return { result: run.rebase.rebase(job, job.task === "rebase" ? job.conflicts : "resolve") };
    };
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "branchSha" && args[1] === "pr-1") {
          run.gh.state.failNext.push("branchSha");
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        const t0 = yield* Clock.currentTimeMillis;
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (now) => now - t0 >= 60 * 60_000),
          400,
        );
        expect(run.rebase.started.length).toBeLessThan(10);
      }),
      run.layer,
    );
  });
});
