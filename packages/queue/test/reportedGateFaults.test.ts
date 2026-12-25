// Faults an independent check reported in the gates: a repo turned private while its job runs, a
// fork refused at its lagging listing's head, a job counted that never started.
import { expect, it } from "@effect/vitest";
import { NotPorted } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("repoFlippedToPrivateWhileJobRunsDoesNotMergePastBillingRefusal", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
      s.strict = true;
      s.behind.push("pr-1-v0");
      s.private = false;
    }),
  );
  run.billing = {
    gate: (isPrivate) =>
      isPrivate
        ? Effect.fail(new NotPorted({ feature: "billing", where: "this deployment" }))
        : Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: () => Effect.void,
    jobRefused: () => Effect.void,
    jobEnded: () => Effect.void,
  };
  run.onCall = (_, name) =>
    Effect.sync(() => {
      if (name === "sandbox.start") {
        run.gh.state.private = true;
        run.gh.state.repoMergeMethods = Option.some(["squash"]);
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      for (let i = 0; i < 8; i++) {
        yield* run.tryTick();
        yield* TestClock.adjust(Duration.minutes(1));
      }
      expect(run.merged()).toEqual([]);
    }),
    run.layer,
  );
});

it.effect("refuseRecordsForksPullRefHeadNotLaggingListingHead", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addForkPr(1);
      const pr = s.pr(1);
      s.branches.set(pr.headRefName, pr.headRefOid);
      pr.headRefOid = "pr-1-old";
    }),
  );
  run.config = { ...run.config, webhooks: true };
  run.withForksLabeled();
  run.review = { hold: () => Effect.fail(new NotPorted({ feature: "review", where: "test" })) };
  return Effect.provide(
    Effect.gen(function* () {
      for (let i = 0; i < 3; i++) {
        yield* run.tryTick();
        yield* TestClock.adjust(Duration.minutes(1));
      }
      const exits = yield* (yield* RepoStore).exits(
        {
          limit: 10,
          outcomes: [],
          days: Option.none(),
          before: Option.none(),
          author: Option.none(),
          pr: Option.some(1),
        },
        Date.now(),
      );
      const e = exits.find((x) => x.pr === 1 && x.outcome === "ejected");
      expect(Option.getOrUndefined(e?.head ?? Option.none())).toBe("pr-1-v0");
    }),
    run.layer,
  );
});

it.effect("prUnlabeledAsItsJobIsCountedStillCountsTheJobThatRan", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
      s.strict = true;
      s.behind.push("pr-1-v0");
    }),
  );
  const started: Array<string> = [];
  const ended: Array<string> = [];
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: (_, id) =>
      Effect.sync(() => {
        started.push(id);
        run.gh.state.pr(1).labels = [];
      }),
    jobRefused: () => Effect.void,
    jobEnded: (_, id) => Effect.sync(() => void ended.push(id)),
  };
  return Effect.provide(
    Effect.gen(function* () {
      for (let i = 0; i < 5; i++) {
        yield* run.tryTick();
        yield* TestClock.adjust(Duration.minutes(1));
      }
      // Told as the sandbox is asked to start the job, after the step checked the PR: the job
      // runs, and counts, as the Rust's `counted` counts it. No end is told of a job that ran.
      expect(started).toHaveLength(1);
      expect(ended).toEqual([]);
    }),
    run.layer,
  );
});

// The premise itself: the PR leaves between the step that records the job and the one that would
// start it. The job never starts, and is never counted.
it.effect("aJobWhosePrLeftBeforeItsStartIsNeverCounted", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
      s.strict = true;
      s.behind.push("pr-1-v0");
    }),
  );
  const started: Array<string> = [];
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: (_, id) => Effect.sync(() => void started.push(id)),
    jobRefused: () => Effect.void,
    jobEnded: () => Effect.void,
  };
  let left = false;
  run.onCall = (_, name) =>
    Effect.sync(() => {
      if (!left && name === "behind") {
        left = true;
        run.gh.state.pr(1).labels = [];
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      for (let i = 0; i < 5; i++) {
        yield* run.tryTick();
        yield* TestClock.adjust(Duration.minutes(1));
      }
      expect(left).toBe(true);
      expect(yield* (yield* QueueStore).job("R/main/1/1/0")).not.toEqual(Option.none());
      expect(run.gh.log.filter(([n]) => n === "sandbox.start")).toEqual([]);
      expect(started).toEqual([]);
    }),
    run.layer,
  );
});
