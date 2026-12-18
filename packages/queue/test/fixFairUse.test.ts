// What a fix in the lane counts toward the workspace's fair use, as the Rust's `counted`: a job
// counts only as its run is asked of the runner. A re-check that is only its commit, of one PR or a
// stack's top layer, is never counted and never asks the plan, so the plan's store down at its
// start neither fails it nor costs the PR a second fix. In the requester's `loop` project each job
// here runs through the adapter.
import { describe, expect, it } from "@effect/vitest";
import { BillingUnavailable } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

/** `ci` fails on the PR's every commit. */
const failingCi = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.checks.set("ci", "Failed");
};

/** A plan that keeps each job counted by its id; down once `down` says so. */
const plan = (run: Run, down: () => boolean) => {
  const counted = new Set<string>();
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: (_, id) =>
      down()
        ? Effect.fail(new BillingUnavailable({ reason: "the plan's store is down" }))
        : Effect.sync(() => void counted.add(id)),
    jobEnded: () => Effect.void,
  };
  return counted;
};

/** Every sandbox job the queue recorded, in the order it asked for them. */
const jobIds = Effect.map(
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ id: string }>`SELECT id FROM jobs`),
  (rows) =>
    rows.map((r) => r.id).sort((a, b) => Number(a.split("/").at(-1)) - Number(b.split("/").at(-1))),
);

describe("a fix in the lane and the workspace's fair use", () => {
  it.effect("a re-check of one PR is not counted: its rebase and its fix are", () => {
    const run = Run.onTheLane(new Fake(failingCi));
    const counted = plan(run, () => false);
    run.rebase.fixGivesUp = "the agent gave up: a flaky test";
    run.rebase.recheckPasses = true;
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect((yield* run.kinds(1)).at(-1)).toBe("merged");
        const [rebase, fix, recheck, ...rest] = yield* jobIds;
        expect(rest).toEqual([]);
        expect(recheck).toBeDefined();
        expect([...counted].sort()).toEqual([rebase, fix].sort());
      }),
      run.layer,
    );
  });

  it.effect(
    "the plan's store down at a re-check's start fails nothing and buys no second fix on the head the agent gave up on",
    () => {
      const run = Run.onTheLane(new Fake(failingCi));
      // Down from the moment the fix has run: its re-check is the next job.
      const counted = plan(run, () => run.rebase.fixes.length > 0);
      run.rebase.fixGivesUp = "the agent gave up: a flaky test";
      run.rebase.recheckPasses = true;
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(run.rebase.fixes).toHaveLength(1);
          expect((yield* run.kinds(1)).at(-1)).toBe("merged");
          expect(counted.size).toBe(2);
        }),
        run.layer,
      );
    },
  );

  it.effect("the re-check of a stack's top layer is not counted", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addStack(10 as never, [1, 2] as never, [2] as never);
        s.required = ["ci"];
        s.checks.set("ci", "Passed");
        s.checksOn.set("pr-2-r1", new Map([["ci", "Failed"]]));
      }),
    );
    const counted = plan(run, () => false);
    run.rebase.fixGivesUp = "the agent gave up: a flaky test";
    run.rebase.recheckPasses = true;
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.rebase.fixes).toHaveLength(1);
        expect(run.merged()).toEqual([1, 2]);
        const ids = yield* jobIds;
        expect(ids).toHaveLength(3);
        expect([...counted].sort()).toEqual(ids.slice(0, 2).sort());
      }),
      run.layer,
    );
  });

  // Not yet as the Rust's: it counts each run it asks of the sandbox; here a job counts once.
  it.todo(
    "a stack's every layer's run counts, and a merge asked again after a rebase that ran out of time counts again; an agent the provider would not run takes back its own run's count only",
  );
  it.todo(
    "a start the runner refused for now (at capacity, GitHub unavailable) did no work: its count does not stand when it is asked again under a new job",
  );
});
