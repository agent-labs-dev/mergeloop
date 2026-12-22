// The row a stop keeps in a job's place holds the PR as long as the run may go on: a run given
// more time after its job gave way to the stop gives the row that time, and the row, past its
// deadline as the tick read it, is let go only as it is when that commits.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady, Queue } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const MIN = 60_000;
/** The requester's JOB_WAIT_MS: a runner's 90 minutes and a 10 minute delivery margin. */
const ALLOWANCE = 100 * MIN;

/** A stack's job running beside the lane, whose stop the sandbox never takes. */
const running = () => {
  const run = Run.new(
    new Fake((s) => {
      s.addStack(10 as PrNumber, [1 as PrNumber, 2 as PrNumber], [1 as PrNumber, 2 as PrNumber]);
      s.required = ["ci"];
      s.checksOn.set(s.head(1 as PrNumber), new Map([["ci", "Failed"]]));
    }),
  ).jobsBesideTheLane(true);
  run.rebase.waitsMs = ALLOWANCE;
  run.rebase.lost = true;
  run.rebase.stopsRefused = 1_000;
  return run;
};

const rows = Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY));
const stopping = Effect.map(rows, (rs) => rs.filter((r) => r.id.endsWith("/stopping")));

/** The job started, then its PR unlabeled an hour in: the job gives way to its stop's row. */
const replaced = (run: Run) =>
  Effect.gen(function* () {
    yield* run.tick();
    const [job] = yield* rows;
    if (job === undefined) throw new Error("no job");
    yield* TestClock.adjust(60 * MIN);
    run.gh.state.pr(1 as PrNumber).labels = [];
    yield* run.tick();
    const [stop] = yield* stopping;
    expect(stop?.deadline).toBe(job.deadline);
    // Queued again: only the stop's row holds the PR now.
    run.gh.state.pr(1 as PrNumber).labels = [TRIGGER];
    run.gh.state.pr(2 as PrNumber).labels = [TRIGGER];
    return job;
  });

const until = (at: number) =>
  Effect.flatMap(Clock.currentTimeMillis, (now) => TestClock.adjust(at - now));

describe("a stop's row and its run's deadline", () => {
  it.effect("a run given more time after its job gave way to the stop holds the PR to then", () => {
    const run = running();
    return Effect.provide(
      Effect.gen(function* () {
        const job = yield* replaced(run);
        const later = (yield* Clock.currentTimeMillis) + ALLOWANCE;
        yield* (yield* Queue).jobExtended(job.id, later);
        yield* until(job.deadline);
        yield* run.tick();
        expect((yield* stopping).map((r) => r.deadline)).toEqual([later]);
        yield* until(later);
        yield* run.tick();
        expect(yield* stopping).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect(
    "a stop's row past its deadline, given more time while its stop is asked, holds on",
    () => {
      const run = running();
      return Effect.provide(
        Effect.gen(function* () {
          const job = yield* replaced(run);
          const queue = yield* Queue;
          let later = 0;
          const stop = run.rebase.stop.bind(run.rebase);
          run.rebase.stop = (id) =>
            Effect.gen(function* () {
              if (later === 0) {
                later = (yield* Clock.currentTimeMillis) + ALLOWANCE;
                yield* Effect.orDie(queue.jobExtended(job.id, later));
              }
              return yield* stop(id);
            });
          yield* until(job.deadline);
          yield* run.tick();
          expect(later).toBeGreaterThan(0);
          expect((yield* stopping).map((r) => r.deadline)).toEqual([later]);
        }),
        run.layer,
      );
    },
  );
});
