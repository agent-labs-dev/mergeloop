// A failed read before any rerun request is not a failed ask of GitHub.
import { expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("a failed retry read does not refuse jobs GitHub was never asked to rerun", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1 as PrNumber);
      s.required = ["ci"];
      s.checks.set("ci", "Failed");
      s.actions = true;
      s.flaky = true;
    }),
  ).jobsBesideTheLane(true);
  return Effect.provide(
    Effect.gen(function* () {
      const at = yield* Effect.clockWith((c) => c.currentTimeMillis);
      // The rate limit happens in the report read, before the rerun request.
      run.gh.state.rateLimitNext = Option.some(["failedJobs", at + 30_000]);
      yield* run.tryTick();
      expect(run.gh.log.filter(([name]) => name === "rerunFailedJobs")).toEqual([]);

      yield* TestClock.adjust("1 minute");
      run.gh.state.failNext = ["checks"];
      yield* run.tick();
      const rows = yield* (yield* QueueStore).jobsUnder(GettingReady.PREP_KEY);
      expect(rows).toHaveLength(1);
      expect(run.gh.state.failNext).toEqual([]);
      expect(run.gh.log.filter(([name]) => name === "rerunFailedJobs")).toEqual([]);

      yield* TestClock.adjust("1 minute");
      yield* run.tick();
      const refusals = yield* run.messages(1, "rerun-failed");
      const refused = (yield* run.flakes()).filter((f) => f.kind === "refused");
      yield* run.tick();
      expect({ refusals, refused, reran: run.gh.state.reran, fixes: run.rebase.fixes }).toEqual({
        refusals: [],
        refused: [],
        reran: ["pr-1-v0"],
        fixes: [],
      });
    }),
    run.layer,
  );
});
