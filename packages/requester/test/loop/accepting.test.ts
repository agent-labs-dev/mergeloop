// A request the runner takes slowly, through the queue's own loop: the runner holds it in
// `Accepting` for its stale window, then it goes through or rolls back. In neither case is a
// second runner job begun beside the first, nor a delivery the lane needs dropped, and the lane
// goes on within the stale window and one retry (the queue's next poll, the runner's next
// delivery), never at the job's deadline.
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { Fake, type State } from "../../../queue/test/support/FakeGitHub.ts";
import { jobsThrough, Run } from "../../../queue/test/support/Run.ts";
import { JOB_WAIT_MS } from "../../src/adapter.ts";
import { runnerOf, scriptedJobs } from "./scriptedRunner.ts";

const MIN = 60_000;

beforeAll(() => {
  jobsThrough.current = scriptedJobs;
});
afterAll(() => {
  jobsThrough.current = undefined;
});

/** Behind a trunk that wants it up to date: its merge takes a rebase job, which may merge. */
const behind = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.strict = true;
  s.behind.push("pr-1-v0");
};

/** Runs the lane until its PR merged, and says when, in minutes. */
const mergedBy = (run: Run, minutes: number) =>
  Effect.gen(function* () {
    yield* Effect.flatMap(Queue, (q) => q.wake);
    yield* run.alarms(
      Effect.map(
        Clock.currentTimeMillis,
        (t) => run.gh.state.pr(1).state === "MERGED" || t >= minutes * MIN,
      ),
      5_000,
    );
    return run.gh.state.pr(1).state;
  });

/** The rebase runs 10 minutes; the lane must merge well before the job's deadline. */
const BY = 13;

describe("a rebase the runner takes slowly", () => {
  it.effect("then rolls back is asked again by the same job, which merges", () => {
    const run = Run.new(new Fake(behind));
    run.rebase.delay = Duration.minutes(10);
    runnerOf(run).hold("rollsBack");
    return Effect.provide(
      Effect.gen(function* () {
        expect(yield* mergedBy(run, BY)).toBe("MERGED");
        // The one that never was, and the one that ran: one at a time, of one queue job.
        expect(runnerOf(run).began()).toBe(2);
        expect(run.rebase.started).toHaveLength(1);
        expect(run.rebase.cancelled).toEqual([]);
        expect(BY * MIN).toBeLessThan(JOB_WAIT_MS);
      }),
      run.layer,
    );
  });

  it.effect("then goes through is attached to, and merges", () => {
    const run = Run.new(new Fake(behind));
    run.rebase.delay = Duration.minutes(10);
    runnerOf(run).hold("goesThrough");
    return Effect.provide(
      Effect.gen(function* () {
        expect(yield* mergedBy(run, BY)).toBe("MERGED");
        expect(runnerOf(run).began()).toBe(1);
        expect(run.rebase.started).toHaveLength(1);
        expect(run.rebase.cancelled).toEqual([]);
      }),
      run.layer,
    );
  });
});

describe("a merge asked after a rebase ran out of time, which the runner takes slowly", () => {
  it.effect(
    "then rolls back is asked again when the rebase's delivery comes again, and merges",
    () => {
      const run = Run.new(new Fake(behind));
      run.rebase.delay = Duration.minutes(10);
      runnerOf(run).timesOut = true;
      runnerOf(run).hold("rollsBack", 1, true);
      return Effect.provide(
        Effect.gen(function* () {
          expect(yield* mergedBy(run, BY)).toBe("MERGED");
          // The rebase, the merge that never was, and the merge that ran.
          expect(runnerOf(run).began()).toBe(3);
          expect(run.rebase.started.filter((id) => id.endsWith("~merge"))).toHaveLength(1);
          expect(run.rebase.cancelled).toEqual([]);
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "then goes through: the rebase's delivery is dropped once, and the merge's is the job's",
    () => {
      const run = Run.new(new Fake(behind));
      run.rebase.delay = Duration.minutes(10);
      runnerOf(run).timesOut = true;
      runnerOf(run).hold("goesThrough", 1, true);
      return Effect.provide(
        Effect.gen(function* () {
          expect(yield* mergedBy(run, BY)).toBe("MERGED");
          expect(runnerOf(run).began()).toBe(2);
          expect(run.rebase.started.filter((id) => id.endsWith("~merge"))).toHaveLength(1);
          expect(run.rebase.cancelled).toEqual([]);
          // The merge the runner took gave its job as long again, though no step saw it asked.
          const jobs = yield* (yield* SqlClient.SqlClient)<{
            started_at: number;
            deadline: number;
          }>`
            SELECT started_at, deadline FROM jobs`;
          expect(jobs.map((j) => j.deadline - j.started_at)).toEqual([2 * JOB_WAIT_MS]);
        }),
        run.layer,
      );
    },
  );
});

describe("a rebase the runner never takes", () => {
  it.effect("is asked again by the same job to its deadline, then its PR is ejected there", () => {
    const run = Run.new(new Fake(behind));
    runnerOf(run).hold("rollsBack", Number.POSITIVE_INFINITY);
    return Effect.provide(
      Effect.gen(function* () {
        // Past its deadline, and past where a second job's would be.
        expect(yield* mergedBy(run, JOB_WAIT_MS / MIN + 30)).not.toBe("MERGED");
        // One queue job, asked again and again: no second job for another deadline.
        const jobs = yield* (yield* SqlClient.SqlClient)<{ id: string }>`SELECT id FROM jobs`;
        expect(jobs).toHaveLength(1);
        const kinds = yield* run.kinds(1);
        expect(kinds.filter((k) => k === "rebasing")).toHaveLength(1);
        expect(kinds.at(-1)).toBe("ejected");
      }),
      run.layer,
    );
  });
});
