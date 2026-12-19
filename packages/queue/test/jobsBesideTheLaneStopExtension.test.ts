// A delivery can extend a job while the tick is replacing its row with a durable stop.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

describe("a job beside the lane becoming a stop", () => {
  it.effect("keeps a deadline extended after the tick read the job", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10 as PrNumber, [1 as PrNumber, 2 as PrNumber], [1 as PrNumber, 2 as PrNumber]);
        s.required = ["ci"];
        s.checksOn.set(s.head(1 as PrNumber), new Map([["ci", "Failed"]]));
      }),
    ).jobsBesideTheLane(true);
    // The requester's JOB_WAIT_MS: a runner's 90 minutes and a 10 minute delivery margin.
    const allowance = 100 * 60_000;
    run.rebase.waitsMs = allowance;
    run.rebase.lost = true;
    run.rebase.stopsRefused = 1_000;
    let departing = false;
    let reads = 0;
    let originalDeadline = 0;
    let extendedUntil = 0;
    run.queueStore = (q) => ({
      jobsUnder: (key) =>
        Effect.gen(function* () {
          const rows = yield* q.jobsUnder(key);
          // The sync, the asks pass, then the running-jobs pass. A stack's delivery
          // starts its next layer and extends the job after this last snapshot.
          if (departing && key === GettingReady.PREP_KEY && ++reads === 3) {
            const job = rows.find((r) => !r.id.endsWith("/stopping"));
            if (job !== undefined) {
              originalDeadline = job.deadline;
              extendedUntil = (yield* Clock.currentTimeMillis) + allowance;
              expect(yield* seed(q.extendJob(job.id, extendedUntil))).toBe(true);
            }
          }
          return rows;
        }),
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        yield* TestClock.adjust(60 * 60_000);
        run.gh.state.pr(1 as PrNumber).labels = [];
        departing = true;
        yield* run.tick();
        expect(extendedUntil).toBeGreaterThan(0);
        const rows = yield* (yield* QueueStore).jobsUnder(GettingReady.PREP_KEY);
        expect(rows).toHaveLength(1);
        // Requeued, its PR must still be held when the stale deadline passes:
        // the next layer has the longer allowance and has not confirmed its stop.
        run.gh.state.pr(1 as PrNumber).labels = [TRIGGER];
        run.gh.state.pr(2 as PrNumber).labels = [TRIGGER];
        const now = yield* Clock.currentTimeMillis;
        yield* TestClock.adjust(originalDeadline - now);
        yield* run.tick();
        const held = yield* (yield* QueueStore).jobsUnder(GettingReady.PREP_KEY);
        expect(held.filter((r) => r.id.endsWith("/stopping"))).toHaveLength(1);
      }),
      run.layer,
    );
  });
});
