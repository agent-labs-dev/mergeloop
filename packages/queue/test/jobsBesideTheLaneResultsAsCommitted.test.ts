// A job beside the lane ends as its row is when the ending commits: a result that came while the
// step was out asking, or since it read the rows, is taken as any result, never replaced by one of
// the step's own and never forgotten unread.
import { beforeEach, describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady, Queue } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { jobsThrough, Run } from "./support/Run.ts";

beforeEach((ctx) => {
  if (jobsThrough.current !== undefined) ctx.skip("uses the script's not-yet answer");
});

const one = 1 as PrNumber;

/** PR 1, its `ci` failed: a fix, beside the lane, whose first start the sandbox has yet to take. */
const failing = () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(one);
      s.required = ["ci"];
      s.checksOn.set(s.head(one), new Map([["ci", "Failed"]]));
    }),
  ).jobsBesideTheLane(true);
  run.rebase.notYet = 1;
  return run;
};

const gaveUp = (head: string) =>
  ({ kind: "event", event: { kind: "FixGaveUp", reason: "a flaky test", heads: [head] } }) as const;

describe("a job beside the lane ends as its row is committed", () => {
  it.effect("a result delivered while the sandbox answers the start is the one taken", () => {
    const run = failing();
    return Effect.provide(
      Effect.gen(function* () {
        const queue = yield* Queue;
        yield* run.tick();
        const [job] = yield* (yield* QueueStore).jobsUnder(GettingReady.PREP_KEY);
        expect(job?.started).toBe(false);
        const head = run.gh.state.head(one);
        // The sandbox answers the start at once, with the fix it published; a result of the same
        // job came first.
        run.rebase.atOnce = true;
        let reported = false;
        run.onCall = (_, name) =>
          Effect.gen(function* () {
            if (name !== "sandbox.start" || reported || job === undefined) return;
            reported = true;
            yield* queue.jobFinished(job.id, gaveUp(head));
          });
        yield* run.tick();
        expect(reported).toBe(true);
        expect(yield* run.messages(one, "prep-left")).toEqual(["a flaky test"]);
        expect(yield* run.messages(one, "published")).toEqual([]);
      }),
      run.layer,
    );
  });

  // Its PR left: the job gives way to its stop, and its result, come or not, is not taken.
  it.effect("a result delivered after the rows were read is not taken once its PR left", () => {
    const run = failing();
    let deliver: (() => Effect.Effect<void, unknown>) | undefined;
    let reads = 0;
    run.queueStore = (q) => ({
      jobsUnder: (key) =>
        Effect.gen(function* () {
          const rows = yield* q.jobsUnder(key);
          // The tick's read, the asks pass, then the jobs pass: the result commits right after
          // this last read, before the job gives way to its stop as its PR left.
          if (deliver !== undefined && key === GettingReady.PREP_KEY && ++reads === 3)
            yield* Effect.orDie(deliver());
          return rows;
        }),
    });
    return Effect.provide(
      Effect.gen(function* () {
        const queue = yield* Queue;
        yield* run.tick();
        const [job] = yield* (yield* QueueStore).jobsUnder(GettingReady.PREP_KEY);
        expect(job?.started).toBe(false);
        const head = run.gh.state.head(one);
        deliver = () => (job === undefined ? Effect.void : queue.jobFinished(job.id, gaveUp(head)));
        run.gh.state.pr(one).labels = [];
        yield* run.tick();
        expect(reads).toBeGreaterThanOrEqual(3);
        expect(yield* run.messages(one, "prep-left")).toEqual([]);
        expect(run.rebase.cancelled).toContain(job?.id);
      }),
      run.layer,
    );
  });
});
