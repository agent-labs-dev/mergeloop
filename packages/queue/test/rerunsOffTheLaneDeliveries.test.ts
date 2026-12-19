// A rerun beside the lane keeps a row of its own, which no sandbox runs: no delivery names it. Its
// asks and its wait decide as they would whatever deliveries (a job's result, more time) commit for
// the other jobs while the rerun is out asking GitHub.
import { beforeEach, describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady, Queue } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { Fake } from "./support/FakeGitHub.ts";
import { jobsThrough, Run } from "./support/Run.ts";

beforeEach((ctx) => {
  if (jobsThrough.current !== undefined) ctx.skip("compares two runs of the script's own sandbox");
});

const one = 1 as PrNumber;

/**
 * What PR 1's rerun beside the lane comes to, with deliveries for PR 2's fix, running beside it, at
 * each of the rerun's GitHub calls.
 */
const outcome = (deliver: boolean) => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(one);
      s.addPr(2 as PrNumber);
      s.required = ["ci"];
      s.checks.set("ci", "Failed");
      s.actions = true;
      // PR 2's failed jobs ran again already: its failure is a fix's.
      s.reran.push(s.head(2 as PrNumber));
    }),
  ).jobsBesideTheLane(true);
  // PR 2's job runs past the rerun's few minutes.
  run.rebase.delay = Duration.hours(1);
  let delivered = 0;
  return Effect.provide(
    Effect.gen(function* () {
      const queue = yield* Queue;
      const q = yield* QueueStore;
      if (deliver)
        run.onCall = (_, name) =>
          Effect.gen(function* () {
            if (name !== "rerunFailedJobs" && name !== "checks") return;
            const now = yield* Clock.currentTimeMillis;
            for (const job of yield* q.jobsUnder(GettingReady.PREP_KEY)) {
              // No delivery names a rerun's row: no sandbox runs it.
              if (job.id.includes("/rerun/")) continue;
              yield* queue.jobExtended(job.id, now + 3_600_000);
              yield* queue.jobFinished(job.id, {
                kind: "error",
                reason: "a late delivery",
                agentUnavailable: null,
              });
              delivered += 1;
            }
          });
      for (let i = 0; i < 2; i++) {
        yield* run.tick();
        yield* TestClock.adjust(Duration.seconds(30));
      }
      return {
        kinds: yield* run.kinds(one),
        flakes: (yield* run.flakes()).filter((f) => f.pr === one).map((f) => [f.head, f.kind]),
        rows: (yield* q.jobsUnder(GettingReady.PREP_KEY))
          .filter((r) => r.id.includes("/rerun/"))
          .map((r) => [r.id, r.deadline]),
        delivered,
      };
    }),
    run.layer,
  );
};

describe("a rerun beside the lane and the deliveries meanwhile", () => {
  it.effect("decides as it would without them", () =>
    Effect.gen(function* () {
      const quiet = yield* outcome(false);
      const busy = yield* outcome(true);
      expect(busy.delivered).toBeGreaterThan(0);
      expect(quiet.kinds).toContain("rerunning");
      expect({ ...busy, delivered: 0 }).toEqual({ ...quiet, delivered: 0 });
    }),
  );
});
