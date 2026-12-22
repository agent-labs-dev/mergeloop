// A PR pushed to as its rebase is asked, through the queue's own loop and the adapter: the job
// judges the branch as it is when the queue asks it, as the Rust's `fetch_layers` reads it, and a
// start that finds the branch moved begins the rebase again with nothing new said on the PR.
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Fake, type State } from "../../../queue/test/support/FakeGitHub.ts";
import { jobsThrough, Run } from "../../../queue/test/support/Run.ts";
import { runnerOf, scriptedJobs } from "./scriptedRunner.ts";

const MIN = 60_000;

beforeAll(() => {
  jobsThrough.current = scriptedJobs;
});
afterAll(() => {
  jobsThrough.current = undefined;
});

/** Behind a trunk that wants it up to date: its merge takes a rebase. */
const behind = (s: State) => {
  s.addPr(1);
  s.required = ["ci"];
  s.strict = true;
  s.behind.push("pr-1-v0");
};

const merges = (run: Run) =>
  Effect.gen(function* () {
    yield* Effect.flatMap(Queue, (q) => q.wake);
    yield* run.alarms(
      Effect.map(
        Clock.currentTimeMillis,
        (t) => run.gh.state.pr(1).state === "MERGED" || t >= 30 * MIN,
      ),
      5_000,
    );
  });

const rebasingSaid = (run: Run) =>
  run.commentsOn(1).filter((c) => c.startsWith("Rebasing onto")).length;

const starts = (run: Run) => run.gh.log.filter(([name]) => name === "sandbox.start").length;

describe("a PR pushed to as its rebase is asked", () => {
  // GitHub's PR read shows the push seconds after its branch does: the job takes the branch's.
  it.effect("whose PR read lags its branch is started once, on the branch's head", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        behind(s);
        s.lagReads = 3;
        s.push(1 as never, "pr-1-v1");
        s.behind.push("pr-1-v1");
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* merges(run);
        expect(run.merged()).toEqual([1]);
        expect(starts(run), "no start on the lagging head").toBe(1);
        expect(rebasingSaid(run)).toBe(1);
      }),
      run.layer,
    );
  });

  it.effect("again and again is said to be rebasing once, and merges once they stop", () => {
    const run = Run.onTheLane(new Fake(behind));
    runnerOf(run).pushesBeforeStart = 5;
    return Effect.provide(
      Effect.gen(function* () {
        yield* merges(run);
        expect(run.merged()).toEqual([1]);
        expect(starts(run), "each push a start of its own").toBe(6);
        expect(rebasingSaid(run)).toBe(1);
      }),
      run.layer,
    );
  });
});
