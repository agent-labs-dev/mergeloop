import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { REPO, Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("F10-551-3: baselines survive alarm/DO restarts and refused writes always settle on person edits", () => {
  it.effect("doesNotStripPersonRetryAfterRestartAndBestEffortReadFailure", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    run.rebase.fail = "conflict";
    return Effect.provide(
      Effect.gen(function* () {
        const q1 = yield* Queue;
        yield* q1.wake;
        for (let i = 0; i < 10 && run.rebase.completions.length === 0; i++) {
          yield* q1.step();
          const next = yield* q1.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
        }
        // Fresh Queue.layer over same SQLite DB (exactly what RepoQueue.withQueue does every alarm):
        yield* Effect.provide(
          Effect.gen(function* () {
            const q2 = yield* Queue;
            yield* run.results(q2);
            run.gh.state.failNext.push("pullRequest", "removeLabel");
            yield* q2.step(); // results
            yield* q2.step(); // lane:main -> bestEffort(readUnit) fails -> eject
            run.rebase.fail = undefined;
            run.gh.state.pr(pr(1)).labels = [FAILED];
            run.gh.state.pr(pr(1)).labels = [FAILED, TRIGGER];
            yield* TestClock.adjust(Duration.seconds(20));
            yield* q2.step(); // outbox retry
            expect(run.labels(pr(1))).toContain(TRIGGER);
          }),
          Layer.fresh(Queue.layer(REPO)),
        );
      }),
      run.layer,
    );
  });

  it.effect("refusedRemovalAfterRestartAndReadFailureStillSettlesWhenPersonRelabels", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    run.rebase.fail = "conflict";
    return Effect.provide(
      Effect.gen(function* () {
        const q1 = yield* Queue;
        yield* q1.wake;
        for (let i = 0; i < 10 && run.rebase.completions.length === 0; i++) {
          yield* q1.step();
          const next = yield* q1.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
        }
        yield* Effect.provide(
          Effect.gen(function* () {
            const q2 = yield* Queue;
            yield* run.results(q2);
            run.gh.state.failNext.push("pullRequest");
            let refuseRemove = true;
            run.onCall = (_, name, args) =>
              Effect.sync(() => {
                if (
                  refuseRemove &&
                  name === "removeLabel" &&
                  args[1] === 1 &&
                  args[2] === TRIGGER
                ) {
                  run.gh.state.failNext.push("removeLabel");
                }
              });
            for (let i = 0; i < 300; i++) {
              yield* q2.step();
              if ((yield* (yield* QueueStore).labelEffects).some((e) => e.refused)) break;
              const next = yield* q2.nextAlarm;
              if (Option.isSome(next)) yield* TestClock.setTime(next.value);
              else break;
            }
            refuseRemove = false;
            run.rebase.fail = undefined;
            yield* TestClock.adjust(Duration.hours(48));
            run.gh.state.pr(pr(1)).labels = [];
            run.gh.state.pr(pr(1)).labels = [TRIGGER];
            yield* q2.wake;
            for (let i = 0; i < 40; i++) {
              yield* run.results(q2);
              yield* q2.step();
              const next = yield* q2.nextAlarm;
              if (Option.isSome(next)) yield* TestClock.setTime(next.value);
              else break;
            }
            expect(run.merged()).toEqual([1]);
          }),
          Layer.fresh(Queue.layer(REPO)),
        );
      }),
      run.layer,
    );
  });
});
