// A failed pass beside a synced lane must not make its unvisited rerun rows look out of the lane.
import { expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady } from "@mergeloop/queue";
import { QueueStore, StoreError } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

it.effect("a failed commit of another ask leaves the held rerun for its next pass", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(pr(1));
      s.required = ["ci"];
      s.actions = true;
      s.rerunNeverStarts = true;
      s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
    }),
  ).jobsBesideTheLane(true);
  let failNextAsk = false;
  let failed = false;
  run.queueStore = (q) => ({
    addJob: (job) =>
      Effect.suspend(() => {
        if (failNextAsk && job.id.includes("/2/rerun/")) {
          failNextAsk = false;
          failed = true;
          return Effect.fail(new StoreError({ message: "cannot commit the new rerun ask" }));
        }
        return q.addJob(job);
      }),
  });
  const reruns = Effect.map(
    Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY)),
    (rows) => rows.filter((r) => r.id.includes("/1/rerun/")),
  );
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tick();
      expect(yield* reruns).toHaveLength(1);
      run.gh.state.addPr(pr(2));
      run.gh.state.checksOn.set(run.gh.state.head(pr(2)), new Map([["ci", "Failed"]]));
      failNextAsk = true;
      yield* TestClock.adjust("2 minutes");
      yield* run.tryTick();
      expect(failed).toBe(true);
      // Main still holds PR 1. Its deadline must be a refusal, even if delayed to the next tick.
      expect(Option.getOrThrow(yield* run.laneInto("main"))).toContain(1);
      yield* run.tick();
      expect(yield* run.messages(1, "rerun-failed")).toEqual([
        "GitHub did not start the failed jobs again within 2 minutes",
      ]);
    }),
    run.layer,
  );
});
