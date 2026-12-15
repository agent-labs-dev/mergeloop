import { describe, expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import {
  MIN,
  play,
  rebaseOnly,
  same,
  scenarios,
  webhookWhileWaiting,
} from "./support/crashSafety.ts";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

describe("crash safety beyond the sweep", () => {
  // From the sweep: a stack merge GitHub landed in part, the step cut right after the merge. The
  // replay ends it as a failed merge, the landed layer merged, not as its unit leaving.
  it.effect("aStackMergeLandedInPartAndCutEndsAsAFailedMerge", () =>
    Effect.gen(function* () {
      const scenario = scenarios.find(
        (s) => s.name === "aStackMergeThatLandedOnlyItsFirstLayerIsSeenThrough",
      );
      if (scenario === undefined) throw new Error("no scenario");
      const whole = yield* play(scenario);
      for (let at = 145; at <= 150; at++) {
        const cut = yield* play(scenario, (run) => {
          run.fault = { at, when: "after" };
        });
        expect(cut.run.evictions, `after call ${at}`).toBe(1);
        same(scenario, cut, whole, `after call ${at}`);
      }
    }),
  );

  it.effect("twoEvictionsInOneRunChangeNothing", () =>
    Effect.gen(function* () {
      const [scenario] = scenarios;
      if (scenario === undefined) throw new Error("no scenario");
      const whole = yield* play(scenario);
      for (let at = 1; at + 7 <= Math.min(whole.run.calls, 30); at += 3) {
        const cut = yield* play(scenario, (run) => {
          run.fault = [
            { at, when: "before" },
            { at: at + 7, when: "before" },
          ];
        });
        expect(cut.run.evictions, `calls ${at}, ${at + 7}`).toBe(2);
        same(scenario, cut, whole, `calls ${at}, ${at + 7}`);
      }
    }),
  );

  // Every fifth call here; every call in the sweeps (`sweeps/webhookWhileWaiting.test.ts`).
  it.effect("aWebhookWhileAStepWaitsOnGitHubIsNotLost", () => webhookWhileWaiting(5));

  it.effect("aRateLimitBetweenTheMergeIntentAndTheAskMergesNothingUnlabeled", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        // The step that records the merge's intent reads the PR's commits last: then GitHub's
        // rate limit is used up for ten minutes, and the label comes off in the fifth.
        const clock = TestClock.testClockWith((c) => Effect.succeed(c.currentTimeMillisUnsafe()));
        let limitedAt = 0;
        const callsAt: Array<number> = [];
        run.onCall = (_, name) =>
          Effect.gen(function* () {
            const now = yield* clock;
            callsAt.push(now);
            if (name !== "commitMessages" || limitedAt !== 0) return;
            limitedAt = now;
            run.gh.state.rateLimitNext = Option.some(["pullRequest", limitedAt + 10 * MIN]);
            run.at(limitedAt + 5 * MIN, (s) => {
              s.pr(1).labels = [];
            });
            // A webhook meanwhile pulls nothing back before the limit lifts.
            run.at(limitedAt + MIN, () => Effect.flatMap(Queue, (queue) => queue.wake));
          });
        yield* run.tryTick();
        yield* run.drain();
        expect(limitedAt).toBeGreaterThan(0);
        expect(run.gh.writes("merge")).toEqual([]);
        expect(run.merged()).toEqual([]);
        expect((yield* run.kinds(1)).at(-1)).toBe("cancelled");
        // Nothing asked GitHub while its limit was used up, the webhook's wakeup included.
        const during = callsAt.filter((at) => at > limitedAt && at < limitedAt + 10 * MIN);
        expect(during).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("aBestEffortWriteGitHubKeepsRefusingWedgesNothing", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
        s.failingAlways = ["stickyComment"];
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.drain();
        expect(run.merged()).toEqual([1, 2]);
        expect(yield* run.kinds(1)).toContain("write-dropped");
        expect((yield* (yield* QueueStore).outbox(10)).length).toBe(0);
      }),
      run.layer,
    );
  });

  it.effect("aLateResultOfATimedOutJobIsRefused", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    run.rebase.custom = (job) => {
      rebaseOnly(run)(job.task);
      const result = run.rebase.rebase(job, "resolve");
      // The first job's container reports long after its deadline.
      return run.rebase.rebases === 1 ? { result, after: Duration.minutes(50) } : { result };
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tryTick();
        yield* run.drain();
        expect(run.merged()).toEqual([1]);
        expect(run.rebase.rebases).toBe(2);
        // The late report was handed to the queue, after the timeout ended its job.
        expect(yield* Clock.currentTimeMillis).toBeGreaterThanOrEqual(50 * 60_000);
        expect(run.rebase.completions).toEqual([]);
        const [first] = run.rebase.started;
        const job = Option.getOrThrow(yield* (yield* QueueStore).job(first ?? ""));
        expect(job.result).toEqual(
          Option.some({ kind: "error", reason: "the job timed out", agentUnavailable: null }),
        );
        // The late report of the first job came after its timeout failed it: nothing read it.
        expect(yield* run.kinds(1)).toEqual([
          "enqueued",
          "rebasing",
          "rebasing",
          "published",
          "merged",
        ]);
        expect(run.gh.state.head(1)).toBe("pr-1-r2");
      }),
      run.layer,
    );
  });
});
