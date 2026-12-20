// The deployment's sandbox switched off while a job runs, through the queue's own loop and the
// adapter: a job the runner holds goes on to its end; one it never took, and a stack's next layer,
// is not asked, and its PR leaves, told why; switched on and labelled again, it runs once.
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { Runner } from "@mergeloop/sandbox";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { Fake, type State } from "../../../queue/test/support/FakeGitHub.ts";
import { jobsThrough, type Run, Run as Runs } from "../../../queue/test/support/Run.ts";
import { runnerOf, scriptedJobs, stackGitHubOf } from "./scriptedRunner.ts";

const MIN = 60_000;
const pr = (n: number) => n as PrNumber;

beforeAll(() => {
  jobsThrough.current = scriptedJobs;
});
afterAll(() => {
  jobsThrough.current = undefined;
});

const wake = Effect.flatMap(Queue, (q) => q.wake);

/** Runs the loop until `done`, or `minutes` in. */
const until = (run: Run, minutes: number, done: () => boolean = () => false) =>
  run.alarms(
    Effect.map(Clock.currentTimeMillis, (t) => done() || t >= minutes * MIN),
    5_000,
  );

/** Behind a trunk that wants it up to date: its merge takes a rebase. */
const behind = (s: State) => {
  s.addPr(pr(1));
  s.required = ["ci"];
  s.strict = true;
  s.behind.push("pr-1-v0");
};

/** A stack of #1 and #2, queued as #10, both behind the trunk, which wants `ci`. */
const stack = (s: State) => {
  s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
  s.required = ["ci"];
  s.behind = [s.head(pr(1)), s.head(pr(2))];
};

/** Whether a comment on `n` says the sandbox is switched off. */
const toldOff = (run: Run, n: number) =>
  run.commentsOn(n).some((c) => c.includes("sandbox is switched off"));

/** The plan's counts, each made and each taken back, by key. */
const counting = (run: Run) => {
  const made: Array<string> = [];
  const back: Array<string> = [];
  run.billing = {
    gate: () => Effect.succeedNone,
    queued: () => Effect.void,
    jobStarted: (_, key) => Effect.sync(() => void made.push(key)),
    jobEnded: (_, key) => Effect.sync(() => void back.push(key)),
    jobRefused: (_, key) => Effect.sync(() => void back.push(key)),
  };
  return {
    made,
    back,
    standing: () => made.filter((k) => !back.includes(k)),
  };
};

describe("the sandbox switched off while a job runs", () => {
  it.effect("one PR's rebase the runner holds goes on to its end, and merges", () => {
    const run = Runs.onTheLane(new Fake(behind));
    run.rebase.delay = Duration.minutes(5);
    const counts = counting(run);
    return Effect.provide(
      Effect.gen(function* () {
        yield* wake;
        yield* until(run, 2, () => runnerOf(run).began() === 1);
        runnerOf(run).switchedOff = true;
        yield* until(run, 30, () => run.merged().length > 0);
        expect([run.merged(), runnerOf(run).began(), counts.standing().length]).toEqual([
          [1],
          1,
          1,
        ]);
        expect(toldOff(run, 1)).toBe(false);
      }),
      run.layer,
    );
  });

  it.effect(
    "one PR's start the runner never took: its count back, the PR told why; labelled again once on, it runs once",
    () => {
      const run = Runs.onTheLane(new Fake(behind));
      const counts = counting(run);
      // The runner takes its start slowly, then rolls it back: it holds nothing of it.
      runnerOf(run).hold("rollsBack", 1);
      return Effect.provide(
        Effect.gen(function* () {
          yield* wake;
          yield* until(run, 1, () => counts.made.length === 1);
          expect(counts.made).toHaveLength(1);
          runnerOf(run).switchedOff = true;
          yield* TestClock.adjust(Runner.STALE_MS);
          yield* until(run, 20, () => toldOff(run, 1));
          expect([toldOff(run, 1), counts.standing(), run.merged()]).toEqual([true, [], []]);
          expect(run.gh.state.pr(1).labels).not.toContain("mergeloop");
          runnerOf(run).switchedOff = false;
          run.gh.state.pr(1).labels = ["mergeloop"];
          yield* wake;
          yield* until(run, 60, () => run.merged().length > 0);
          expect([run.merged(), counts.standing().length]).toEqual([[1], 1]);
        }),
        run.layer,
      );
    },
  );

  it.effect(
    "a stack between its layers: the next not asked, its ref gone, its PRs told why; labelled again once on, it merges",
    () => {
      const run = Runs.new(new Fake(stack));
      run.rebase.delay = Duration.minutes(5);
      const counts = counting(run);
      return Effect.provide(
        Effect.gen(function* () {
          yield* wake;
          yield* until(run, 2, () => runnerOf(run).began() === 1);
          runnerOf(run).switchedOff = true;
          yield* until(run, 30, () => toldOff(run, 1) || toldOff(run, 2));
          expect(runnerOf(run).began()).toBe(1);
          expect([stackGitHubOf(run).moves, [...stackGitHubOf(run).refs.keys()]]).toEqual([[], []]);
          expect(toldOff(run, 1) || toldOff(run, 2)).toBe(true);
          expect(counts.made).toHaveLength(1);
          expect(run.merged()).toEqual([]);
          runnerOf(run).switchedOff = false;
          for (const n of [1, 2]) run.gh.state.pr(n).labels = ["mergeloop"];
          yield* wake;
          yield* until(run, 120, () => run.merged().length === 2);
          expect(run.merged()).toEqual([1, 2]);
          // Layer 1 ran under the first run, and each layer once under the second.
          expect([runnerOf(run).began(), counts.made.length]).toEqual([3, 3]);
        }),
        run.layer,
      );
    },
  );
});
