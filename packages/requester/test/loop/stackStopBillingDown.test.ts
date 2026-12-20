// A stack beside the lane whose stop is asked while the plan's store is down: its count owed back
// never holds the stop, so the stack is let go, reaches the lane and merges, as a lone PR does.
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { BillingUnavailable, GettingReady } from "@mergeloop/queue";
import { Runner } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Fake } from "../../../queue/test/support/FakeGitHub.ts";
import { jobsThrough, type Run, Run as Runs } from "../../../queue/test/support/Run.ts";
import { QueueStore } from "../../../store/src/index.ts";
import { runnerOf, scriptedJobs, stackRecordsIn } from "./scriptedRunner.ts";

beforeAll(() => {
  jobsThrough.current = scriptedJobs;
});
afterAll(() => {
  jobsThrough.current = undefined;
});

/** The plan whose take-backs fail while `down.on`. */
const billing = (run: Run, down: { on: boolean }) => {
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: () => Effect.void,
    jobEnded: () => Effect.void,
    jobRefused: () =>
      down.on
        ? Effect.fail(new BillingUnavailable({ reason: "the plan's store is down" }))
        : Effect.void,
  };
};

describe("a job beside the lane let go while the plan's store is down", () => {
  for (const shape of ["a stack", "a lone PR"] as const)
    it.effect(`of ${shape}: its stop taken, it reaches the lane and merges`, () => {
      const run = Runs.new(
        new Fake((s) => {
          if (shape === "a stack") s.addStack(10, [1, 2], [1, 2]);
          else s.addPr(1);
          s.required = ["ci"];
          s.checks.set("ci", "Passed");
          s.pr(1).conflicting = true;
        }),
      ).jobsBesideTheLane(true);
      // The runner takes its start slowly, then rolls it back: it holds nothing of it.
      runnerOf(run).hold("rollsBack", 1);
      const down = { on: false };
      billing(run, down);
      const prs = shape === "a stack" ? [1, 2] : [1];
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          const store = yield* QueueStore;
          const [job] = yield* store.jobsUnder(GettingReady.PREP_KEY);
          if (job === undefined) throw new Error("no job beside the lane");
          // Unlabelled, its start rolled back, the plan's store down as its stop is asked.
          for (const n of prs) run.gh.state.pr(n).labels = [];
          yield* TestClock.adjust(Runner.STALE_MS);
          down.on = true;
          yield* run.tick();
          expect(yield* store.jobsUnder(GettingReady.PREP_KEY)).toEqual([]);
          // Its conflict resolved and labelled again, it merges, the store still down.
          run.gh.state.pr(1).conflicting = false;
          for (const n of prs) run.gh.state.pr(n).labels = ["mergeloop"];
          yield* run.tick();
          yield* run.tick();
          for (const n of prs) expect(run.gh.state.pr(n).state).toBe("MERGED");
          // A stack's count is owed back still, on its run's record, for what retries it.
          if (shape === "a stack") expect(yield* stackRecordsIn(run).owing).toEqual([job.id]);
        }),
        run.layer,
      );
    });
});
