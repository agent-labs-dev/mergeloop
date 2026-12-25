// A stated limit, as the Rust's: a PR whose reads keep failing has its job run again at every poll
// (a rebase and its status each time) until `JOB_ERRORS_FOR`, then is ejected. Spacing the tries
// would need a new "not before" per failing PR; kept as an expected failure so a change is seen.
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
    // The read of the PR's branch after each rebase fails; the one its job is recorded with does not.
    let rebased = false;
    run.rebase.custom = (job) => {
      run.rebase.rebases = 0;
      rebased = true;
      return { result: run.rebase.rebase(job, job.task === "rebase" ? job.conflicts : "resolve") };
    };
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (rebased && name === "branchSha" && args[1] === "pr-1") {
          rebased = false;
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
