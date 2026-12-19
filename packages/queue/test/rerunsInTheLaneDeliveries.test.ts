// A rerun in the lane writes only the lane's run, which no delivery writes: a job's result or more
// time (`jobFinished`, `jobExtended`) committed while the rerun is out asking GitHub changes nothing
// of what it decides.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const one = 1 as PrNumber;

/** PR 1 on the lane, its `ci` failed, its failed jobs run again. */
const failing = () =>
  Run.onTheLane(
    new Fake((s) => {
      s.addPr(one);
      s.required = ["ci"];
      s.checks.set("ci", "Failed");
      s.actions = true;
    }),
  );

/** What the run does, with every job's delivery committed at each rerun ask if `deliver`. */
const outcome = (deliver: boolean) =>
  Effect.gen(function* () {
    const run = failing();
    let delivered = 0;
    return yield* Effect.provide(
      Effect.gen(function* () {
        const queue = yield* Queue;
        const q = yield* QueueStore;
        if (deliver)
          run.onCall = (_, name) =>
            Effect.gen(function* () {
              if (name !== "rerunFailedJobs") return;
              const now = yield* Clock.currentTimeMillis;
              for (const job of yield* q.jobsUnder("main")) {
                yield* queue.jobFinished(job.id, {
                  kind: "error",
                  reason: "a late delivery",
                  agentUnavailable: null,
                });
                yield* queue.jobExtended(job.id, now + 3_600_000);
                delivered += 1;
              }
            });
        yield* run.drain();
        return {
          kinds: yield* run.kinds(one),
          merged: run.merged(),
          run: Option.isSome(yield* q.run("main")),
          delivered,
        };
      }),
      run.layer,
    );
  });

describe("a rerun in the lane and the deliveries meanwhile", () => {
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
