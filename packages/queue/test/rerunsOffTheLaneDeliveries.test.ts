// A rerun beside the lane keeps a row of its own, which no sandbox runs: no delivery names it. PR
// 2's fix runs beside the lane, started and not yet reported, while PR 1's failed jobs run again.
// The fix's extensions, committed as the rerun reads the failed jobs and asks for them again, and
// its result, committed as the rerun reads the checks, land on the fix's row, which publishes. PR
// 1's rerun decides as it would without them.
import { beforeEach, describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady, Queue } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./support/FakeGitHub.ts";
import { jobsThrough, Run } from "./support/Run.ts";

beforeEach((ctx) => {
  if (jobsThrough.current !== undefined) ctx.skip("compares two runs of the script's own sandbox");
});

const one = 1 as PrNumber;
const two = 2 as PrNumber;

const FIXED = { kind: "event", event: { kind: "Fixed", head: "pr-2-fixed" } } as const;

const outcome = (deliver: boolean) => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(two);
      s.required = ["ci"];
      s.checks.set("ci", "Failed");
      s.actions = true;
      // PR 2's failed jobs ran again already: its failure is a fix's.
      s.reran.push(s.head(two));
      s.flaky = true;
      s.rerunLag = 1;
    }),
  ).jobsBesideTheLane(true);
  // PR 2's fix reports nothing of its own: its result is the one delivered.
  run.rebase.lost = true;
  const seen = { extended: [] as Array<[number, number]>, finished: false };
  return Effect.provide(
    Effect.gen(function* () {
      const queue = yield* Queue;
      const q = yield* QueueStore;
      yield* run.tick();
      const [fix] = yield* q.jobsUnder(GettingReady.PREP_KEY);
      expect(fix?.started).toBe(true);
      expect(Option.isNone(fix?.result ?? Option.none())).toBe(true);
      const id = fix?.id as string;
      run.gh.state.addPr(one);
      if (deliver)
        run.onCall = (_, name) =>
          Effect.gen(function* () {
            // Only while the fix runs: once its result is taken, its row is gone.
            const row = Option.getOrUndefined(yield* q.job(id));
            if (row === undefined || Option.isSome(row.result)) return;
            if (name === "failedJobs" || name === "rerunFailedJobs") {
              yield* queue.jobExtended(id, row.deadline + 60_000);
              seen.extended.push([row.deadline, Option.getOrThrow(yield* q.job(id)).deadline]);
            } else if (name === "checks" && run.gh.state.reran.length > 1) {
              yield* queue.jobFinished(id, FIXED);
              seen.finished = Option.isSome(Option.getOrThrow(yield* q.job(id)).result);
              run.rebase.lost = false;
            }
          });
      // The rerun's ask, then its wait, then the fix's result taken.
      if (!deliver) run.rebase.lost = false;
      yield* run.tick();
      yield* run.tick();
      yield* run.tick();
      return {
        seen,
        one: {
          kinds: yield* run.kinds(one),
          flakes: (yield* run.flakes()).filter((f) => f.pr === one).map((f) => [f.head, f.kind]),
          asks: run.gh.log.filter(([n]) => n === "rerunFailedJobs").length,
        },
        two: yield* run.kinds(two),
      };
    }),
    run.layer,
  );
};

describe("a rerun beside the lane and the deliveries meanwhile", () => {
  it.effect("land on the fix beside it, and change nothing of the rerun", () =>
    Effect.gen(function* () {
      const quiet = yield* outcome(false);
      const busy = yield* outcome(true);
      expect(busy.seen.extended).toHaveLength(2);
      for (const [before, after] of busy.seen.extended) expect(after).toBeGreaterThan(before);
      expect(busy.seen.finished).toBe(true);
      expect(busy.two).toContain("published");
      expect(quiet.one.kinds).toContain("rerunning");
      expect(quiet.one.asks).toBe(1);
      expect(busy.one).toEqual(quiet.one);
    }),
  );
});
