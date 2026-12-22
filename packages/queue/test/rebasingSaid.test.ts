// "Rebasing onto" is said once a rebase: a start that found the branch pushed to begins it again
// with nothing new to say, but a push once the rebase is over begins a new one, which says so.
import { expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import type { JobRun } from "../src/Run.ts";
import { Fake } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

it.effect("a push once a rebase is over begins a new one, said again", () => {
  const run = Run.onTheLane(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
      s.strict = true;
      s.behind.push("pr-1-v0");
      s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
    }),
  );
  let pushed = false;
  // The author pushes as the lane waits for the rebased head's checks.
  run.onCall = (_, name) =>
    Effect.sync(() => {
      if (!pushed && name === "checks" && run.rebase.rebases === 1) {
        pushed = true;
        run.gh.state.push(1 as never, "pr-1-v1");
        run.gh.state.behind.push("pr-1-v1");
      }
    });
  return Effect.provide(
    Effect.gen(function* () {
      yield* run.tick();
      expect(pushed).toBe(true);
      expect(run.rebase.rebases).toBe(2);
      expect(run.commentsOn(1).filter((c) => c.startsWith("Rebasing onto"))).toHaveLength(2);
    }),
    run.layer,
  );
});

// The job a rebase adds is new, read off the branches first: no delivery can reach it. Getting
// ready runs PR 2's job beside the lane while PR 1's second rebase reads PR 1's branch for its
// job's record, before that job is under the trunk: PR 2's job's
// result and more time, committed during the read, land on its row and change nothing of PR 1's
// rebase.
const BESIDE = {
  kind: "event",
  event: { kind: "Rebased", head: "pr-2-prep", base: "main-0" },
} as const;

const outcome = (deliver: boolean) => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.addPr(2);
      s.required = ["ci"];
      s.checksOn.set("pr-1-r1", new Map([["ci", "Pending"]]));
      s.pr(2).conflicting = true;
    }),
  ).jobsBesideTheLane(true);
  let beside: string | undefined;
  // The heads each rebase of PR 1 was given to judge.
  const judged: Array<string | undefined> = [];
  run.rebase.custom = (j) => {
    if (j.number === 1) judged.push(j.layers[0]?.headRefOid);
    if (j.number === 2 && beside === undefined) {
      beside = j.id;
      return { after: Duration.hours(2), result: BESIDE };
    }
    return { result: run.rebase.rebase(j, "resolve") };
  };
  let pushed = false;
  const seen = { extended: [] as Array<[number, number]>, open: false, finished: false };
  return Effect.provide(
    Effect.gen(function* () {
      // PR 1 got ready before it was queued: getting ready leaves it be, and rebases PR 2 only.
      yield* seed(
        Effect.flatMap(QueueStore, (q) =>
          q.setPrepMark({ pr: 1, kind: "left", head: "pr-1-v0", at: 0, why: Option.none() }),
        ),
      );
      const queue = yield* Queue;
      const q = yield* QueueStore;
      run.onCall = (_, name, args) =>
        Effect.gen(function* () {
          // The author pushes to PR 1 as the lane waits for its rebased head's checks.
          if (!pushed && name === "checks" && args[1] === "pr-1-r1" && beside !== undefined) {
            pushed = true;
            run.gh.state.push(1 as never, "pr-1-v1");
            return;
          }
          if (!deliver || !pushed || seen.finished || name !== "branchSha") return;
          if (args[1] !== run.gh.state.pr(1).headRefName) return;
          // The read of the next job's record: that job is not yet under the trunk.
          const lane = (yield* q.run("main")) as Option.Option<JobRun>;
          if (Option.isNone(lane)) return;
          const next = `${lane.value.id}/${lane.value.jobs}`;
          if ((yield* q.jobsUnder("main")).some((j) => j.id === next)) return;
          if (lane.value.waiting.kind !== "none") return;
          const id = beside as string;
          const row = Option.getOrThrow(yield* q.job(id));
          seen.open = Option.isNone(row.result);
          const before = row.deadline;
          yield* queue.jobExtended(id, before + 3_600_000);
          seen.extended.push([before, Option.getOrThrow(yield* q.job(id)).deadline]);
          yield* queue.jobFinished(id, BESIDE);
          seen.finished = Option.isSome(Option.getOrThrow(yield* q.job(id)).result);
        });
      for (let i = 0; i < 10 && !run.merged().includes(1 as never); i++) {
        yield* run.tick();
        yield* TestClock.adjust(Duration.minutes(1));
      }
      return {
        seen,
        pushed,
        kinds: yield* run.kinds(1 as never),
        said: run.commentsOn(1).filter((c) => c.startsWith("Rebasing onto")).length,
        judged,
        merged: run.merged(),
      };
    }),
    run.layer,
  );
};

it.effect(
  "a rebase decides as it would whatever deliveries to another job commit as it reads the branch",
  () =>
    Effect.gen(function* () {
      const quiet = yield* outcome(false);
      const busy = yield* outcome(true);
      expect(quiet.pushed).toBe(true);
      expect(quiet.said).toBe(2);
      expect(busy.seen.extended).toHaveLength(1);
      for (const [before, after] of busy.seen.extended) expect(after).toBeGreaterThan(before);
      expect(busy.seen.open).toBe(true);
      expect(busy.seen.finished).toBe(true);
      expect({ ...busy, seen: quiet.seen }).toEqual(quiet);
    }),
);
