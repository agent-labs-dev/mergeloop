// Faults an independent check reported in a job's billing calls, each as it wrote it but for its
// assertion, which now says what the Rust's `counted` gives: a job counts from its sandbox call,
// is taken back only when its agent was not run, and the plan unread fails the job on the PR's
// clock of failures. Each changed line is marked.
import { expect, it } from "@effect/vitest";
import { forQueue, BillingUnavailable as Unavailable } from "@mergeloop/billing";
import { Loop, Queue, QueueConfig } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("aStartWithNoSandboxIsNeitherCountedNorTakenBack", () => {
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
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: (_, id) => Effect.sync(() => void started.push(id)),
    jobRefused: () => Effect.void,
    jobEnded: (_, id) => Effect.sync(() => void ended.push(id)),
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

/**
 * The deployment's billing, as the server binds it: its store down raises the billing package's
 * own `BillingUnavailable`, another class under the queue's tag.
 */
const deployed = (down: { jobStarted: boolean; jobEnded: boolean }, ended: Array<string> = []) =>
  forQueue(
    {
      gate: () => Effect.succeedNone,
      queued: () => Effect.void,
      jobStarted: () =>
        down.jobStarted
          ? Effect.fail(new Unavailable({ reason: "the plan's store is down", cause: undefined }))
          : Effect.void,
      jobEnded: (_, __, run) =>
        down.jobEnded
          ? Effect.fail(new Unavailable({ reason: "the plan's store is down", cause: undefined }))
          : Effect.sync(() => void ended.push(run)),
      jobRefused: () => Effect.void,
    },
    { installationId: 1, account: "o" },
  );

/** When PR 1 was ejected, in ms from the start, and what its ejection said. */
const ejection = Effect.map(
  Effect.flatMap(RepoStore, (s) => s.events(Option.none(), 1_000_000)),
  (es) => {
    const e = es.find((x) => x.pr === 1 && x.kind === "ejected");
    return e === undefined ? undefined : ([Date.parse(e.at), e.message] as const);
  },
);

it.effect("billingUnavailableAtJobStartedEjectsOnThePrsClockOfFailuresWithItsReason", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
      s.strict = true;
      s.behind.push("pr-1-v0");
    }),
  );
  run.billing = deployed({ jobStarted: true, jobEnded: false });
  return Effect.provide(
    Effect.gen(function* () {
      yield* Effect.flatMap(Queue, (q) => q.wake);
      yield* run.alarms(
        Effect.map(Clock.currentTimeMillis, (t) => t >= 85 * 60_000),
        2_000,
      );
      // The plan down at every start fails each job, as the Rust's: past the PR's clock of
      // failures (30 minutes), before the job's own deadline, it is ejected, saying why.
      expect(run.merged()).toEqual([]);
      const [at, said] = (yield* ejection) ?? [Number.NaN, ""];
      expect(at).toBeGreaterThanOrEqual(Duration.toMillis(Loop.JOB_ERRORS_FOR));
      expect(at).toBeLessThan(Duration.toMillis((yield* QueueConfig).jobTimeout));
      expect(said).toContain("the plan could not be read");
    }),
    run.layer,
  );
});

// Unlike the Rust, on purpose: its take-back failing failed the job. Here a run is taken back as
// its result is delivered, and a delivery that cannot take it back waits, to be delivered again.
it.effect(
  "billingUnavailableAtARunsTakeBackHoldsItsResultUntilTheRunIsTakenBackDifferingFromTheRustOnPurpose",
  () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.required = ["ci"];
        s.strict = true;
        s.behind.push("pr-1-v0");
      }),
    );
    // The first job's agent the provider will not run, as the plan is down for its take-back.
    run.rebase.unavailable = "the provider is down";
    const down = { jobStarted: false, jobEnded: true };
    const ended: Array<string> = [];
    run.billing = deployed(down, ended);
    run.at(10 * 60_000, () => {
      down.jobEnded = false;
      run.rebase.unavailable = undefined;
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* Effect.flatMap(Queue, (q) => q.wake);
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (t) => t >= 40 * 60_000),
          2_000,
        );
        expect(ended.length, "the run is taken back once the plan is back").toBeGreaterThan(0);
        expect(yield* ejection, "the plan's outage fails no job").toBeUndefined();
        expect(run.merged()).toEqual([1]);
      }),
      run.layer,
    );
  },
);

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
    jobRefused: () => Effect.void,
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
    jobRefused: () => Effect.void,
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
