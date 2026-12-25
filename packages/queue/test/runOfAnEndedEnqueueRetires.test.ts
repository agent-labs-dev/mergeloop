// A run whose enqueue the sync ended, a fork layer joining it in a stack, retires at its next
// step: its entry leaves the lane, the PR waiting behind it starts at once, and a sandbox job it
// still waits for is finished with it. PR 1 leaves once, for the ejection, with no word of a
// removal.
import { expect, it } from "@effect/vitest";
import { RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

/** PR 1 runs for `job`, with PR 3 behind it; at half a minute a fork layer joins PR 1. */
const joined = (job: Duration.Duration) => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.addPr(3);
    }),
  );
  run.withForksLabeled();
  run.rebase.delay = job;
  run.at(30_000, (s) => {
    s.addForkPr(2);
    s.stacks.set(10 as never, [1, 2] as never);
    for (const n of [1, 2]) {
      s.pr(n).stack = Option.some({ number: 10 as never, baseRefName: "main" });
      s.pr(n).labels = [TRIGGER];
    }
    s.pr(2).baseRefName = "pr-1";
  });
  const outcome = Effect.gen(function* () {
    yield* run.webhook();
    yield* run.quiet();
    expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "ejected"]);
    expect(run.commentsOn(1).filter((c) => c.startsWith("Left the queue"))).toEqual([]);
    const sql = yield* SqlClient.SqlClient;
    // Changed: a job's id names its repo first.
    const jobs = yield* sql<{ id: string; finished_at: number | null }>`
      SELECT id, finished_at FROM jobs ORDER BY id`;
    const started = (yield* (yield* RepoStore).events(Option.some(3 as never), 10)).find(
      (e) => e.kind === "rebasing",
    );
    return {
      first: jobs.find((j) => j.id.includes("main/1/")),
      unfinished: jobs.filter((j) => j.finished_at === null).map((j) => j.id),
      started: started?.at,
      merged: run.merged(),
    };
  });
  return { run, outcome };
};

it.effect("theRunRetiresAtItsJobsResultAndTheNextPrStartsAtOnce", () => {
  // The job's result comes at 3:40, between two ticks.
  const { run, outcome } = joined(Duration.seconds(210));
  return Effect.provide(
    Effect.gen(function* () {
      const { first, started } = yield* outcome;
      expect(first?.finished_at).toBe(220_000);
      // It reported first: nothing is asked to stop.
      expect(run.rebase.cancelled).toEqual([]);
      expect(started, "PR 3 starts as PR 1's run retires").toBe(new Date(220_000).toISOString());
    }),
    run.layer,
  );
});

it.effect("theRunRetiringAtItsJobsDeadlineFinishesTheJob", () => {
  // The job outlives its deadline: the run retires then, and its job ends with it. Its result
  // never comes, as from a sandbox that died.
  const { run, outcome } = joined(Duration.hours(30));
  run.at(2 * 3_600_000, () => {
    run.rebase.completions = run.rebase.completions.filter((c) => !c.id.includes("main/1/"));
  });
  return Effect.provide(
    Effect.gen(function* () {
      // Finished jobs are pruned by then: one left unfinished is not.
      const { first, unfinished } = yield* outcome;
      expect(unfinished.filter((id) => id === first?.id || id.includes("main/1/"))).toEqual([]);
      // Its sandbox is asked to stop each job the run ended without, once the ending stands.
      // Each job outlives its deadline: each is asked to stop, PR 1's at its retire.
      expect(run.rebase.cancelled).toEqual(run.rebase.started);
      expect(run.rebase.cancelled[0]).toContain("main/1/");
    }),
    run.layer,
  );
});

it.effect("aPrQueuedAgainHasItsNewEnqueuesRunRetiredOnce", () => {
  // PR 1 queued as a draft and taken out by a person, then queued again ready; its run is the
  // one a fork layer's stack ends: its second enqueue leaves once, for the ejection.
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.pr(1).isDraft = true;
    }),
  );
  run.withForksLabeled();
  run.rebase.delay = Duration.minutes(3);
  run.at(20_000, (s) => {
    s.pr(1).labels = [];
  });
  run.at(80_000, (s) => {
    s.pr(1).isDraft = false;
    s.pr(1).labels = [TRIGGER];
  });
  run.at(150_000, (s) => {
    s.addForkPr(2);
    s.stacks.set(10 as never, [1, 2] as never);
    for (const n of [1, 2]) {
      s.pr(n).stack = Option.some({ number: 10 as never, baseRefName: "main" });
      s.pr(n).labels = [TRIGGER];
    }
    s.pr(2).baseRefName = "pr-1";
  });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.webhook();
      yield* run.quiet();
      const kinds = yield* run.kinds(1);
      expect(kinds.slice(kinds.lastIndexOf("enqueued"))).toEqual([
        "enqueued",
        "rebasing",
        "ejected",
      ]);
      expect(kinds.filter((k) => k === "enqueued")).toHaveLength(2);
      expect(run.commentsOn(1).at(-1)).toMatch(/^Stacks with a PR from a fork/);
    }),
    run.layer,
  );
});
