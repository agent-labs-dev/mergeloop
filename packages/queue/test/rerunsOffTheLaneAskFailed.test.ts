// When a rerun beside the lane counts as asked and failed: only when a request of GitHub failed.
// A failed read before any request, or no run left to ask, asks nothing, and its deadline is no
// refusal. A row that already had a request fail keeps that through a pass that reads nothing,
// and a failed read of the failed jobs, a report only, still asks.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

const asks = (run: Run) =>
  run.gh.log.filter(([n]) => n === "rerunFailedJobs").map(([, , runId]) => runId);

const rerunRows = Effect.map(
  Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY)),
  (rows) =>
    rows.filter((r) => r.id.includes("/rerun/")).map((r) => r.id.replace(/^.*\/rerun\/\d+/, "")),
);

const later = (run: Run, d: Duration.Input) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(d);
    yield* run.tick();
  });

/** PR 1's `ci` failed on an Actions run, a flaky job. */
const flaky = (s: State) => {
  s.addPr(pr(1));
  s.required = ["ci"];
  s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
  s.actions = true;
  s.flaky = true;
};

const refusals = (run: Run) =>
  Effect.gen(function* () {
    return {
      said: yield* run.messages(1, "rerun-failed"),
      noted: (yield* run.flakes()).filter((f) => f.kind === "refused").length,
    };
  });

describe("a rerun beside the lane, a request of GitHub failed or not", () => {
  it.effect("run 1 started, run 2's request failing: a failed ask, run 1 not asked again", () => {
    const run = Run.new(
      new Fake((s) => {
        flaky(s);
        s.required = ["ci", "lint"];
        s.checksOn.set(
          s.head(pr(1)),
          new Map([
            ["ci", "Failed"],
            ["lint", "Failed"],
          ]),
        );
        s.secondWorkflow = ["lint"];
      }),
    ).jobsBesideTheLane(true);
    let n = 0;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "rerunFailedJobs" && ++n === 2) run.gh.state.failNext.push("rerunFailedJobs");
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toEqual([1, 2]);
        expect(yield* rerunRows).toEqual(["/failed"]);
        expect((yield* run.flakes()).filter((f) => f.kind === "reran")).toHaveLength(1);
        yield* later(run, "30 seconds");
        // Run 1 runs again already: only run 2 is asked, and both started.
        expect(asks(run)).toEqual([1, 2, 2]);
        expect(yield* rerunRows).toEqual(["/failed/answered"]);
        expect(yield* refusals(run)).toEqual({ said: [], noted: 0 });
      }),
      run.layer,
    );
  });

  it.effect("its request failed, then a pass whose read fails: still a failed ask", () => {
    const run = Run.new(
      new Fake((s) => {
        flaky(s);
        s.failNext = ["rerunFailedJobs"];
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* rerunRows).toEqual(["/failed"]);
        run.gh.state.failNext = ["checks"];
        yield* later(run, "30 seconds");
        expect(run.gh.state.failNext).toEqual([]);
        expect(asks(run)).toHaveLength(1);
        expect(yield* rerunRows).toEqual(["/failed"]);
        // Its deadline, every read failing till then: the failed request is refused.
        run.gh.state.failNext = ["checks", "checks", "checks", "checks"];
        yield* later(run, "2 minutes");
        expect(asks(run)).toHaveLength(1);
        expect(yield* refusals(run)).toEqual({
          said: ["GitHub did not start the failed jobs again within 2 minutes"],
          noted: 1,
        });
      }),
      run.layer,
    );
  });

  it.effect("its failed jobs' report failing to read: asked all the same, started", () => {
    const run = Run.new(
      new Fake((s) => {
        flaky(s);
        s.failNext = ["failedJobs"];
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(run.gh.state.failNext).toEqual([]);
        expect(asks(run)).toEqual([1]);
        expect(run.gh.state.reran).toEqual(["pr-1-v0"]);
        expect(yield* rerunRows).not.toContain("/failed");
        expect(yield* refusals(run)).toEqual({ said: [], noted: 0 });
      }),
      run.layer,
    );
  });

  it.effect("a pass whose read fails, then one that asks and starts: answered, no refusal", () => {
    const run = Run.new(
      new Fake((s) => {
        flaky(s);
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        const at = yield* Effect.clockWith((c) => c.currentTimeMillis);
        run.gh.state.rateLimitNext = Option.some(["failedJobs", at + 30_000]);
        yield* run.tryTick();
        expect(asks(run)).toEqual([]);
        expect(yield* rerunRows).toEqual([""]);
        run.gh.state.failNext = ["checks"];
        yield* later(run, "40 seconds");
        expect(asks(run)).toEqual([]);
        expect(yield* rerunRows).toEqual([""]);
        yield* later(run, "10 seconds");
        expect(asks(run)).toEqual([1]);
        expect(run.gh.state.reran).toEqual(["pr-1-v0"]);
        expect(yield* refusals(run)).toEqual({ said: [], noted: 0 });
        expect(run.rebase.fixes).toEqual([]);
      }),
      run.layer,
    );
  });

  it.effect("asked again with no run left to ask: dropped at once, nothing asked", () => {
    const run = Run.new(
      new Fake((s) => {
        flaky(s);
      }),
    ).jobsBesideTheLane(true);
    // The pass that asks is cut after its request: the next asks again, and GitHub runs it already.
    let cut = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (!cut && name === "rerunFailedJobs") {
          cut = true;
          run.commitFault = run.commits + 1;
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        // The replay of the cut pass asks again, and finds the run going: nothing asked, the row
        // dropped then, not watched as answered.
        yield* run.tick();
        expect(cut).toBe(true);
        expect(asks(run)).toEqual([1]);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* refusals(run)).toEqual({ said: [], noted: 0 });
      }),
      run.layer,
    );
  });
});
