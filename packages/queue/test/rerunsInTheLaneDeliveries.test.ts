// A rerun in the lane writes only the lane's run, which no delivery writes. Getting ready runs PR 2's
// job beside the lane while PR 1's failed jobs run again: the job's extensions and its result,
// committed as the rerun reads the failed jobs, asks for them again and reads the checks, land on
// the job's row, are taken the next tick, and change nothing of what the rerun decides.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

const one = 1 as PrNumber;
const two = 2 as PrNumber;

/** PR 1's `ci` failed on the lane and passes run again; PR 2 conflicts, rebased beside the lane. */
const busyRepo = () =>
  Run.new(
    new Fake((s) => {
      s.addPr(one);
      s.addPr(two);
      s.required = ["ci"];
      s.actions = true;
      s.flaky = true;
      s.checks.set("ci", "Passed");
      s.checksOn.set("pr-1-r1", new Map([["ci", "Failed"]]));
      s.pr(2).conflicting = true;
    }),
  ).jobsBesideTheLane(true);

const REBASED = {
  kind: "event",
  event: { kind: "Rebased", head: "pr-2-prep", base: "main-0" },
} as const;

/** What the rerun of PR 1 does, with PR 2's job's deliveries committed at its calls if `deliver`. */
const outcome = (deliver: boolean) =>
  Effect.gen(function* () {
    const run = busyRepo();
    let job: string | undefined;
    run.rebase.custom = (j) => {
      if (j.number === two && job === undefined) {
        job = j.id;
        // Reports nothing of its own: its result is the one delivered.
        return { after: Duration.hours(2), result: REBASED };
      }
      return { result: run.rebase.rebase(j, "resolve") };
    };
    const seen = { extended: [] as Array<[number, number]>, finished: false, taken: false };
    return yield* Effect.provide(
      Effect.gen(function* () {
        // PR 1 got ready before it was queued: getting ready leaves it be, and rebases PR 2 only.
        yield* seed(
          Effect.flatMap(QueueStore, (q) =>
            q.setPrepMark({ pr: 1, kind: "left", head: "pr-1-v0", at: 0, why: Option.none() }),
          ),
        );
        const queue = yield* Queue;
        const q = yield* QueueStore;
        const extend = Effect.gen(function* () {
          const id = job as string;
          const before = Option.getOrThrow(yield* q.job(id)).deadline;
          yield* queue.jobExtended(id, before + 3_600_000);
          seen.extended.push([before, Option.getOrThrow(yield* q.job(id)).deadline]);
        });
        if (deliver)
          run.onCall = (_, name) =>
            Effect.gen(function* () {
              if (job === undefined || seen.finished) return;
              if (name === "failedJobs" && seen.extended.length === 0) yield* extend;
              if (name === "rerunFailedJobs" && seen.extended.length === 1) yield* extend;
              if (name === "checks" && run.gh.state.reran.length > 0) {
                seen.finished = true;
                run.gh.state.pr(2).conflicting = false;
                run.gh.state.push(2, "pr-2-prep");
                yield* queue.jobFinished(job, REBASED);
                expect(Option.isSome(Option.getOrThrow(yield* q.job(job)).result)).toBe(true);
              }
            });
        // The tick the rerun is asked for and passes in.
        yield* run.tick();
        yield* TestClock.adjust(Duration.minutes(1));
        if (deliver) {
          // Recorded on the job's row, past every write of the rerun's step, its deadline the
          // last one delivered.
          const row = Option.getOrThrow(yield* q.job(job as string));
          expect(Option.isSome(row.result)).toBe(true);
          expect(row.deadline).toBe(seen.extended.at(-1)?.[1]);
        }
        yield* run.tick();
        if (deliver) seen.taken = Option.isNone(yield* q.job(job as string));
        yield* TestClock.adjust(Duration.minutes(1));
        yield* run.tick();
        return {
          seen,
          rerun: {
            kinds: yield* run.kinds(one),
            comments: run.commentsOn(one),
            reran: run.gh.state.reran,
            first: run.merged()[0],
          },
          merged: run.merged(),
        };
      }),
      run.layer,
    );
  });

describe("a rerun in the lane and the deliveries meanwhile", () => {
  it.effect("records them on the job beside the lane, and decides as it would without them", () =>
    Effect.gen(function* () {
      const quiet = yield* outcome(false);
      const busy = yield* outcome(true);
      expect(busy.seen.extended).toHaveLength(2);
      for (const [before, after] of busy.seen.extended) expect(after).toBeGreaterThan(before);
      expect(busy.seen.finished).toBe(true);
      expect(busy.seen.taken).toBe(true);
      expect(quiet.rerun.kinds).toContain("rerunning");
      expect(quiet.rerun.comments.at(-1)).toContain("likely flaky");
      expect(busy.rerun).toEqual(quiet.rerun);
      expect(busy.merged).toEqual([one, two]);
    }),
  );
});
