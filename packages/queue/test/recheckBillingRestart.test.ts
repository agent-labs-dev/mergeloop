// The agent's give-up on a head holds across a run that fails before its re-check is recorded.
// Unlike the Rust, on purpose: its give-up lived only in its job, so a re-check whose start failed
// for a reason outside the PR (billing unavailable, a push that failed) ended the job with it, and
// the next job asked the agent to fix the same unchanged head again. Here the give-up is kept with
// the lane in the step that decides the re-check, and only a new head earns a new fix.
import { expect, it } from "@effect/vitest";
import { BillingUnavailable } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect(
  "a lower layer's re-check whose count fails keeps the agent's give-up on that head, differing from the Rust on purpose",
  () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addStack(10 as never, [1, 2] as never, [2] as never);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
      }),
    );
    run.rebase.rebasesOnce = true;
    run.rebase.fixGivesUp = "the agent gave up: a flaky test";
    let failedCount = false;
    run.billing = {
      gate: () => Effect.succeedNone,
      queued: () => Effect.void,
      jobStarted: () =>
        Effect.suspend(() => {
          if (!failedCount && run.rebase.fixes.length === 1) {
            failedCount = true;
            return Effect.fail(new BillingUnavailable({ reason: "the plan's store is down" }));
          }
          return Effect.void;
        }),
      jobRefused: () => Effect.void,
      jobEnded: () => Effect.void,
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.quiet();
        expect(failedCount).toBe(true);
        expect(
          run.rebase.fixes,
          "the unchanged head earns no second fix after the agent gave up",
        ).toHaveLength(1);
        expect(run.merged()).toEqual([]);
      }),
      run.layer,
    );
  },
);

it.effect(
  "a re-check of one PR whose push fails keeps the agent's give-up on that head, differing from the Rust on purpose",
  () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
      }),
    );
    run.rebase.rebasesOnce = true;
    run.rebase.fixGivesUp = "the agent gave up: a flaky test";
    run.rebase.recheckPushFails = 1;
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.quiet();
        expect(run.rebase.recheckPushFails, "the re-check's push failed once").toBe(0);
        expect(run.rebase.fixes, "no second fix on the unchanged head").toHaveLength(1);
        expect(run.merged()).toEqual([]);
      }),
      run.layer,
    );
  },
);

it.effect("a head pushed after the agent gave up earns its own fix", () => {
  const run = Run.onTheLane(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
      s.checks.set("ci", "Failed");
    }),
  );
  run.rebase.rebasesOnce = true;
  run.rebase.fixGivesUp = "the agent gave up: a flaky test";
  run.rebase.recheckPushFails = 1;
  // The author pushes as the re-check's push fails: the next run judges a new head.
  run.onCall = (_, name) =>
    Effect.sync(() => {
      if (name === "forceUpdateBranch" || run.rebase.recheckPushFails !== 0 || pushed) return;
      pushed = true;
      run.gh.state.push(1 as never, "pr-1-authors");
    });
  let pushed = false;
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.webhook();
      yield* run.quiet();
      expect(pushed).toBe(true);
      expect(run.rebase.fixes, "the new head earned a fix of its own").toHaveLength(2);
    }),
    run.layer,
  );
});

it.effect(
  "a give-up on one layer of a stack is no give-up on another: the layer above earns its fix",
  () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addStack(10 as never, [1, 2] as never, [2] as never);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
      }),
    );
    run.rebase.rebasesOnce = true;
    run.rebase.fixGivesUp = "the agent gave up: a flaky test";
    let failedCount = false;
    run.billing = {
      gate: () => Effect.succeedNone,
      queued: () => Effect.void,
      jobStarted: () =>
        Effect.suspend(() => {
          if (!failedCount && run.rebase.fixes.length === 1) {
            failedCount = true;
            // As the run ends, the bottom layer's check passes on its unchanged head, and only the
            // layer above still fails.
            run.gh.state.checksOn.set(run.gh.state.head(1 as never), new Map([["ci", "Passed"]]));
            return Effect.fail(new BillingUnavailable({ reason: "the plan's store is down" }));
          }
          return Effect.void;
        }),
      jobRefused: () => Effect.void,
      jobEnded: () => Effect.void,
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.quiet();
        expect(failedCount).toBe(true);
        expect(run.rebase.fixes, "the layer above earned a fix of its own").toHaveLength(2);
      }),
      run.layer,
    );
  },
);
