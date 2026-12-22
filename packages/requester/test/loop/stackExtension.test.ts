// A stack's run asks each layer of the runner in turn, and each ask gives its queue job as long
// again from then: the deadline the store keeps is measured from the clock as it is.
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { Fake } from "../../../queue/test/support/FakeGitHub.ts";
import { jobsThrough, Run } from "../../../queue/test/support/Run.ts";
import { JOB_WAIT_MS } from "../../src/adapter.ts";
import { scriptedJobs } from "./scriptedRunner.ts";

const MIN = 60_000;

beforeAll(() => {
  jobsThrough.current = scriptedJobs;
});
afterAll(() => {
  jobsThrough.current = undefined;
});

describe("a stack's second layer", () => {
  it.effect("gives its job as long again from when it is asked, not from the clock's start", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addStack(10 as never, [1, 2] as never, [2] as never);
        s.required = ["ci"];
        s.strict = true;
        s.behind.push("pr-1-v0", "pr-2-v0");
      }),
    );
    run.rebase.delay = Duration.minutes(10);
    return Effect.provide(
      Effect.gen(function* () {
        yield* Effect.flatMap(Queue, (q) => q.wake);
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (t) => t >= 15 * MIN),
          5_000,
        );
        const jobs = yield* (yield* SqlClient.SqlClient)<{ started_at: number; deadline: number }>`
          SELECT started_at, deadline FROM jobs`;
        const [job] = jobs;
        expect(job).toBeDefined();
        // Its first layer took ten minutes: the second was asked then, and the job waits from then.
        expect((job?.deadline ?? 0) - (job?.started_at ?? 0)).toBeGreaterThan(JOB_WAIT_MS);
      }),
      run.layer,
    );
  });
});
