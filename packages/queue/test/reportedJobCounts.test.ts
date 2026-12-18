// Faults an independent check reported in a job's billing calls, each as it wrote it but for its
// assertion, which now says what the Rust's `counted` gives: a job counts from its sandbox call,
// is taken back only when its agent was not run, and the plan unread fails the job on the PR's
// clock of failures. Each changed line is marked.
import { expect, it } from "@effect/vitest";
import { BillingUnavailable, Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("retryingJobEndedOutboxOpIsNotDeletedByEjectionComment", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
      s.strict = true;
      s.behind.push("pr-1-v0");
    }),
  );
  run.rebase.refuse = "notPorted";
  const started: Array<string> = [];
  const ended: Array<string> = [];
  let failJobEndedOnce = true;
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: (_, id) => Effect.sync(() => void started.push(id)),
    jobEnded: (_, id) =>
      Effect.suspend(() => {
        if (failJobEndedOnce) {
          failJobEndedOnce = false;
          return Effect.fail(new BillingUnavailable({ reason: "transient blip" }));
        }
        ended.push(id);
        return Effect.void;
      }),
  };
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.webhook();
      yield* run.quiet();
      // A deployment with no sandbox asks the runner for no run: nothing is counted, nothing
      // taken back.
      expect(started).toEqual([]);
      expect(ended).toEqual([]);
    }),
    run.layer,
  );
});

it.effect("billingUnavailableAtJobStartedFor85MinutesDoesNotEjectPr", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
      s.strict = true;
      s.behind.push("pr-1-v0");
    }),
  );
  let down = true;
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: () =>
      down ? Effect.fail(new BillingUnavailable({ reason: "down" })) : Effect.void,
    jobEnded: () => Effect.void,
  };
  return Effect.provide(
    Effect.gen(function* () {
      yield* Effect.flatMap(Queue, (q) => q.wake);
      yield* run.alarms(
        Effect.map(Clock.currentTimeMillis, (t) => t >= 85 * 60_000),
        2_000,
      );
      down = false;
      yield* run.alarms(
        Effect.map(Clock.currentTimeMillis, (t) => t >= 100 * 60_000),
        2_000,
      );
      // was: merged; the plan down at every start fails each job, as the Rust's, and past the
      // PR's clock of failures (30 minutes, not the job's deadline) it is ejected.
      expect(run.merged()).toEqual([]);
      expect(yield* run.kinds(1)).toContain("ejected");
    }),
    run.layer,
  );
});

it.effect("normalRebaseFailedCallsBillingJobEndedOnce", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
      s.strict = true;
      s.behind.push("pr-1-v0");
    }),
  );
  run.rebase.fail = "conflict";
  const ended: Array<string> = [];
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: () => Effect.void,
    jobEnded: (_, id) => Effect.sync(() => void ended.push(id)),
  };
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.webhook();
      yield* run.quiet();
      expect(ended).toHaveLength(0); // was: 1; a failed rebase ran, and still counts
    }),
    run.layer,
  );
});

// A job that failed in the sandbox for any other reason than its agent not run did its work, and
// keeps its count: no end is told of it.
it.effect("aJobThatFailedForAnotherReasonIsNotTakenBack", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
      s.strict = true;
      s.behind.push("pr-1-v0");
    }),
  );
  run.rebase.custom = () => ({
    result: { kind: "error", reason: "git crashed", agentUnavailable: null },
  });
  const started: Array<string> = [];
  const ended: Array<string> = [];
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: (_, id) => Effect.sync(() => void started.push(id)),
    jobEnded: (_, id) => Effect.sync(() => void ended.push(id)),
  };
  return Effect.provide(
    Effect.gen(function* () {
      yield* Effect.flatMap(Queue, (q) => q.wake);
      yield* run.alarms(
        Effect.map(Clock.currentTimeMillis, (t) => t >= 3 * 60_000),
        2_000,
      );
      expect(started.length).toBeGreaterThan(0);
      expect(ended).toEqual([]);
    }),
    run.layer,
  );
});
