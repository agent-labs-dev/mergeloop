// A PR already on its trunk, through the queue's own loop and the adapter: its rebase is kept as
// it is, as the Rust's `restack` keeps it. No runner is asked and nothing is counted; the lane waits
// for its checks and merges it.
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Fake } from "../../../queue/test/support/FakeGitHub.ts";
import { jobsThrough, Run } from "../../../queue/test/support/Run.ts";
import { runnerOf, scriptedJobs } from "./scriptedRunner.ts";

const MIN = 60_000;

beforeAll(() => {
  jobsThrough.current = scriptedJobs;
});
afterAll(() => {
  jobsThrough.current = undefined;
});

describe("a PR already on its trunk", () => {
  it.effect("is asked of no runner and counted nothing, waits for its checks, and merges", () => {
    // On its trunk, its checks still running: the lane rebases it before it judges them.
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addPr(1);
        s.required = ["ci"];
        s.checks.set("ci", "Pending");
      }),
    );
    runnerOf(run).asGitHubSays = true;
    const counted: Array<string> = [];
    run.billing = {
      gate: () => Effect.succeedNone,
      queued: () => Effect.void,
      jobStarted: (_, id) => Effect.sync(() => void counted.push(id)),
      jobEnded: () => Effect.void,
      jobRefused: () => Effect.void,
    };
    run.at(5 * MIN, (s) => {
      s.checks.set("ci", "Passed");
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* Effect.flatMap(Queue, (q) => q.wake);
        yield* run.alarms(
          Effect.map(
            Clock.currentTimeMillis,
            (t) => run.gh.state.pr(1).state === "MERGED" || t >= 30 * MIN,
          ),
          5_000,
        );
        expect(run.merged()).toEqual([1]);
        expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
        expect(runnerOf(run).began(), "no runner was asked").toBe(0);
        expect(counted, "nothing was counted").toEqual([]);
        expect(run.gh.state.head(1 as never), "kept as it is").toBe("pr-1-v0");
      }),
      run.layer,
    );
  });
});
