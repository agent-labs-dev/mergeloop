import { expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore, StoreError } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import type { LaneRun } from "../src/Run.ts";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { REPO, Run } from "./support/Run.ts";

it.effect("aTickFinishingAForkDropBeforeItsRunReplaysDoesNotCancelIt", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addForkPr(1);
      s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
    }),
  );
  run.config = { ...run.config, webhooks: true };
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.labeled(1, "pr-1-v0");
      const q = yield* QueueStore;
      yield* run.alarms(
        Effect.map(q.run("main"), (r) => {
          const job = Option.getOrUndefined(r) as LaneRun | undefined;
          return job?.kind === "job" && job.waiting.kind === "poll";
        }),
      );
      // Both the lane and the tick are due when this alarm is delivered late.
      yield* TestClock.adjust(Duration.minutes(1));
      run.gh.state.push(1, "pr-1-pushed");
      const store = yield* RepoStore;
      let commitsLeft = Number.POSITIVE_INFINITY;
      run.onCall = (_, name, args) =>
        Effect.sync(() => {
          if (name === "removeLabel" && args[2] === TRIGGER) {
            // First commit: labels recorded. Second: the run's final transaction.
            commitsLeft = 2;
          }
        });
      const failing = RepoStore.of({
        ...store,
        transaction: (body) =>
          Effect.suspend(() => {
            commitsLeft -= 1;
            return commitsLeft === 0
              ? Effect.fail(new StoreError({ message: "final commit failed" }))
              : store.transaction(body);
          }),
      });
      // Build the scheduler against the same stores, with one transient failed transaction.
      yield* Effect.provideService(
        Effect.provide(
          Effect.gen(function* () {
            const queue = yield* Queue;
            expect(Result.isFailure(yield* Effect.result(queue.runDue))).toBe(true);
            // runDue holds the failed lane back, so the tick has finished its leaving already.
            expect((yield* run.kinds(1)).slice(-2)).toEqual(["pushed", "dequeued"]);
            // The drop's commit ended its run with it: no run is left to replay.
            expect(Option.isNone(yield* q.run("main"))).toBe(true);
            yield* queue.runDue;
            expect((yield* run.kinds(1)).slice(-2)).toEqual(["pushed", "dequeued"]);
          }),
          Queue.layer(REPO),
        ),
        RepoStore,
        failing,
      );
    }),
    run.layer,
  );
});
