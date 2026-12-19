// What a rerun beside the lane does in the cases its body claims: a stack's pass reported on each
// layer, a stack's refusal read on its layer, GitHub's limit stopping the pass, a repeat's checks
// read failing, two runs of which one fails to start, a repeat's doubt read as running, the row's
// deadline kept through a retry, and a push found before the ask.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GettingReady } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

const asks = (run: Run) => run.gh.log.filter(([n]) => n === "rerunFailedJobs");

const rerunRows = Effect.map(
  Effect.flatMap(QueueStore, (q) => q.jobsUnder(GettingReady.PREP_KEY)),
  (rows) => rows.filter((r) => r.id.includes("/rerun/")),
);

/** Ticks half a minute later: inside the rerun's two minutes. */
const halfMinute = (run: Run) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(Duration.seconds(30));
    yield* run.tick();
  });

const minute = (run: Run) =>
  Effect.gen(function* () {
    yield* TestClock.adjust(Duration.minutes(1));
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

/** Stack 10: PR 1's `ci` failed on an Actions run, a flaky job; PR 2's passed. */
const flakyStack = (s: State) => {
  s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
  s.required = ["ci"];
  s.checksOn.set(s.head(pr(1)), new Map([["ci", "Failed"]]));
  s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
  s.actions = true;
  s.flaky = true;
};

describe("a rerun beside the lane", () => {
  it.effect("of a stack that passes is reported on the layer it ran for", () => {
    const run = Run.new(new Fake(flakyStack)).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        for (let i = 0; i < 4 && run.merged().length < 2; i++) yield* minute(run);
        expect(asks(run)).toHaveLength(1);
        expect(yield* run.messages(1, "rerun-passed")).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect("of a stack GitHub refused is not asked again on that layer's head", () => {
    const run = Run.new(
      new Fake((s) => {
        flakyStack(s);
        s.rerunRefused = Option.some("403 not allowed");
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        run.gh.state.rerunRefused = Option.none();
        yield* minute(run);
        yield* minute(run);
        expect(asks(run)).toHaveLength(1);
        expect(run.rebase.fixes).toEqual([["ci"]]);
      }),
      run.layer,
    );
  });

  it.effect("stops its pass at GitHub's limit on its ask, and asks once it lifts", () => {
    const run = Run.new(new Fake(flaky)).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        const at = yield* Effect.clockWith((c) => c.currentTimeMillis);
        run.gh.state.rateLimitNext = Option.some(["rerunFailedJobs", at + 30_000]);
        yield* run.tryTick();
        // Refused by the limit: nothing taken for a failure, the row waits as it was.
        expect(run.gh.state.reran).toEqual([]);
        expect(yield* rerunRows).toHaveLength(1);
        expect((yield* rerunRows)[0]?.id.endsWith("/answered")).toBe(false);
        yield* minute(run);
        expect(run.gh.state.reran).toEqual(["pr-1-v0"]);
      }),
      run.layer,
    );
  });

  it.effect("stops its pass at GitHub's limit on reading the failed jobs", () => {
    const run = Run.new(new Fake(flaky)).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        const at = yield* Effect.clockWith((c) => c.currentTimeMillis);
        run.gh.state.rateLimitNext = Option.some(["failedJobs", at + 30_000]);
        yield* run.tryTick();
        expect(asks(run)).toEqual([]);
        expect(yield* rerunRows).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect("asked again, whose read of the checks fails, is asked once that read works", () => {
    const run = Run.new(
      new Fake((s) => {
        flaky(s);
        s.failNext = ["rerunFailedJobs"];
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        run.gh.state.failNext = ["checks"];
        yield* halfMinute(run);
        expect(asks(run)).toHaveLength(1);
        expect(run.gh.state.reran).toEqual([]);
        yield* halfMinute(run);
        expect(asks(run)).toHaveLength(2);
        expect(run.gh.state.reran).toEqual(["pr-1-v0"]);
      }),
      run.layer,
    );
  });

  it.effect("of two runs, the second failing to start, notes the first's jobs", () => {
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
    let second = false;
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name !== "rerunFailedJobs") return;
        if (second) run.gh.state.failNext.push("rerunFailedJobs");
        second = true;
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(2);
        const reran = (yield* run.flakes()).filter((f) => f.pr === 1 && f.kind === "reran");
        expect(reran).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect("asked again after a cut, GitHub in doubt, waits it out as running", () => {
    const run = Run.new(
      new Fake((s) => {
        flaky(s);
        s.rerunLag = 1;
      }),
    ).jobsBesideTheLane(true);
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
        yield* run.tick();
        for (let i = 0; i < 4 && !run.merged().includes(1); i++) yield* minute(run);
        expect(asks(run)).toHaveLength(2);
        expect(run.gh.state.rerunsAlreadyRunning).toBe(1);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
        expect(run.rebase.fixes).toEqual([]);
        expect(run.merged()).toEqual([1]);
      }),
      run.layer,
    );
  });

  it.effect("keeps the deadline it was recorded with through a failed ask", () => {
    const run = Run.new(
      new Fake((s) => {
        flaky(s);
        s.failNext = ["rerunFailedJobs"];
        s.rerunNeverStarts = true;
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const [row] = yield* rerunRows;
        expect(row?.deadline).toBe((row?.startedAt ?? 0) + 120_000);
        yield* minute(run);
        const [answered] = yield* rerunRows;
        expect(answered?.id.endsWith("/answered")).toBe(true);
        expect(answered?.deadline).toBe(row?.deadline);
      }),
      run.layer,
    );
  });

  it.effect("pushed to before its ask is recorded asks nothing and says nothing", () => {
    const run = Run.new(new Fake(flaky)).jobsBesideTheLane(true);
    let pushed = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (!pushed && name === "branchSha" && args[1] === "pr-1") {
          pushed = true;
          run.gh.state.push(pr(1), "pr-1-v1");
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(pushed).toBe(true);
        expect(asks(run)).toEqual([]);
        expect(yield* run.kinds(pr(1))).not.toContain("rerunning");
      }),
      run.layer,
    );
  });

  it.effect("whose PR's notes show it asked on that head already asks as a repeat", () => {
    const run = Run.new(
      new Fake((s) => {
        flaky(s);
        s.flaky = false;
        s.rerunLag = 2;
      }),
    ).jobsBesideTheLane(true);
    const s = run.gh.state;
    // GitHub already runs PR 1's failed jobs again, and its listing lags; the notes say so.
    s.rerun(s.workflowRun("pr-1-v0", "ci"));
    run.onCall = (_, name) =>
      Effect.sync(() => {
        if (name === "rerunFailedJobs") s.checksOn.set("pr-1-v0", new Map([["ci", "Passed"]]));
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* seed(
          Effect.flatMap(QueueStore, (q) =>
            q.setFlake({ pr: 1, head: "pr-1-v0", kind: "reran", at: 0, body: "[]" }),
          ),
        );
        yield* run.tick();
        for (let i = 0; i < 4 && !run.merged().includes(1); i++) yield* minute(run);
        expect(asks(run)).toHaveLength(1);
        expect(s.rerunsAlreadyRunning).toBe(1);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
        expect(run.merged()).toEqual([1]);
      }),
      run.layer,
    );
  });

  it.effect(
    "held by GitHub's limit past its deadline, never asked: dropped unasked, no refusal",
    () => {
      const run = Run.new(new Fake(flaky)).jobsBesideTheLane(true);
      return Effect.provide(
        Effect.gen(function* () {
          // The limit at its first ask, until past its two minutes: GitHub is never asked.
          const at = yield* Effect.clockWith((c) => c.currentTimeMillis);
          run.gh.state.rateLimitNext = Option.some(["rerunFailedJobs", at + 150_000]);
          // The pass waits the limit out: it lifts past the row's deadline.
          yield* run.tryTick();
          expect(yield* Effect.clockWith((c) => c.currentTimeMillis)).toBeGreaterThan(120_000);
          expect(run.gh.state.refused).toBe(1);
          expect(run.gh.state.reran).toEqual([]);
          expect(yield* rerunRows).toHaveLength(1);
          // The limit lifted, its deadline past: dropped unasked, nothing refused, no fix.
          yield* minute(run);
          expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
          expect(run.rebase.fixes).toEqual([]);
          // Judged again, asked anew.
          for (let i = 0; i < 2 && run.gh.state.reran.length === 0; i++) yield* minute(run);
          expect(run.gh.state.reran).toEqual(["pr-1-v0"]);
          expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
          expect(run.rebase.fixes).toEqual([]);
        }),
        run.layer,
      );
    },
  );

  it.effect("stopped by GitHub's limit on its ask, visits no other trunk until it lifts", () => {
    const run = Run.new(
      new Fake((s) => {
        flaky(s);
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addBranch("release");
        s.addPr(pr(2));
        s.pr(pr(2)).baseRefName = "release";
        s.checksOn.set(s.head(pr(2)), new Map([["ci", "Passed"]]));
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        const at = yield* Effect.clockWith((c) => c.currentTimeMillis);
        run.gh.state.rateLimitNext = Option.some(["rerunFailedJobs", at + 30_000]);
        yield* run.tryTick();
        // The ask alone was refused: nothing else was asked of GitHub while the limit held.
        expect(run.gh.state.refused).toBe(1);
        expect(run.gh.state.reran).toEqual([]);
        yield* minute(run);
        expect(run.gh.state.reran).toEqual(["pr-1-v0"]);
      }),
      run.layer,
    );
  });

  it.effect("whose branch moved ahead of its PR's read asks nothing on the old head", () => {
    const run = Run.new(
      new Fake((s) => {
        flaky(s);
        s.failNext = ["rerunFailedJobs"];
      }),
    ).jobsBesideTheLane(true);
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(asks(run)).toHaveLength(1);
        // Pushed to, the PR's own read still at its old head.
        run.gh.state.branches.set("pr-1", "pr-1-v1");
        yield* minute(run);
        expect(asks(run)).toHaveLength(1);
        expect(run.gh.state.reran).toEqual([]);
        expect(yield* rerunRows).toEqual([]);
        expect(yield* run.messages(1, "rerun-failed")).toEqual([]);
      }),
      run.layer,
    );
  });
});
