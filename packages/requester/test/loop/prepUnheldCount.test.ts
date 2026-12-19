// A job beside the lane (getting a PR ready) asked of the runner gives its fair-use count back as it
// ends, at its deadline or with its PR unlabelled, where no runner holds it (`Sandbox.ending`). One
// a runner holds keeps it; an ending whose take-back fails keeps it too, and ends all the same.
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { BillingUnavailable, GettingReady } from "@mergeloop/queue";
import { Runner } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "../../../queue/test/support/FakeGitHub.ts";
import { jobsThrough, Run } from "../../../queue/test/support/Run.ts";
import { QueueStore } from "../../../store/src/index.ts";
import { runnerOf, scriptedJobs } from "./scriptedRunner.ts";

beforeAll(() => {
  jobsThrough.current = scriptedJobs;
});
afterAll(() => {
  jobsThrough.current = undefined;
});

/** A PR conflicting with its trunk, getting ready beside the lane, its job asked as `runner` says. */
const ending = (
  how: "unlabelled" | "deadline",
  runner: "rollsBack" | "goesThrough",
  billingDown = false,
) => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
      s.checks.set("ci", "Passed");
      s.pr(1).conflicting = true;
    }),
  ).jobsBesideTheLane(true);
  // Taken slowly: rolled back, it never runs; gone through, the runner holds its run.
  runnerOf(run).hold(runner, Number.POSITIVE_INFINITY);
  const standing = new Set<string>();
  const refunded: Array<string> = [];
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: (_, key) => Effect.sync(() => void standing.add(key)),
    jobEnded: () => Effect.void,
    jobRefused: (_, key) =>
      billingDown
        ? Effect.fail(new BillingUnavailable({ reason: "the plan's store is down" }))
        : Effect.sync(() => {
            standing.delete(key);
            refunded.push(key);
          }),
  };
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tick();
      const store = yield* QueueStore;
      const [row] = yield* store.jobsUnder(GettingReady.PREP_KEY);
      if (row === undefined) throw new Error("the job beside the lane was not recorded");
      const key = `${row.id} ${Option.getOrThrow(row.asked)}`;
      expect([...standing]).toEqual([key]);
      if (how === "unlabelled") {
        run.gh.state.pr(1).labels = [];
        yield* TestClock.adjust(Runner.STALE_MS);
      } else {
        yield* TestClock.setTime(row.deadline);
      }
      yield* run.tick();
      return { key, standing, refunded, row: yield* store.job(row.id), run };
    }),
    run.layer,
  );
};

describe("a job beside the lane, asked but held by no runner", () => {
  for (const how of ["unlabelled", "deadline"] as const)
    it.effect(`takes its count back as it ends: ${how}`, () =>
      Effect.gen(function* () {
        const r = yield* ending(how, "rollsBack");
        expect(r.row).toEqual(Option.none());
        expect(r.run.rebase.started).toEqual([]);
        expect(r.refunded).toEqual([r.key]);
        expect(r.standing.has(r.key)).toBe(false);
      }),
    );

  for (const how of ["unlabelled", "deadline"] as const)
    it.effect(`ends all the same, its count kept, where it cannot be taken back: ${how}`, () =>
      Effect.gen(function* () {
        const r = yield* ending(how, "rollsBack", true);
        expect(r.row).toEqual(Option.none());
        expect(r.refunded).toEqual([]);
        expect(r.standing.has(r.key)).toBe(true);
      }),
    );
});

describe("a job beside the lane its runner holds", () => {
  for (const how of ["unlabelled", "deadline"] as const)
    it.effect(`keeps its count as it ends: ${how}`, () =>
      Effect.gen(function* () {
        const r = yield* ending(how, "goesThrough");
        expect(r.refunded).toEqual([]);
        expect(r.standing.has(r.key)).toBe(true);
      }),
    );
});
