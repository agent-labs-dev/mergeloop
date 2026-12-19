// The alarm's budget of GitHub requests spent in a lane's step is a failure like any other: the
// step fails, and the failing bound (`JOB_ERRORS_FOR`) ends a job whose every poll spends it. One
// case alone differs: a rerun's wait that a spent budget ended steps next a poll later, so the step
// after it does not run inside the same spent alarm.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { QueueStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const one = 1 as PrNumber;
const POLL = 60_000;

/** Ticks the repo a minute at a time, for `minutes`, through failed steps. */
const tickFor = (run: Run, minutes: number) =>
  Effect.gen(function* () {
    for (let m = 0; m < minutes; m++) {
      yield* TestClock.adjust(Duration.minutes(1));
      yield* run.tryTick();
    }
  });

/** PRs 1 and 2 on the lane, `ci` as given. */
const twoPrs = (ci: "Pending" | "Failed") =>
  Run.onTheLane(
    new Fake((s) => {
      s.addPr(one);
      s.addPr(2 as PrNumber);
      s.required = ["ci"];
      s.checks.set("ci", ci);
    }),
  );

describe("the alarm's budget spent in a lane's step", () => {
  it.effect("ending a rerun's wait, steps next a poll later, in another alarm", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addPr(one);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
        s.actions = true;
        s.rerunNeverStarts = true;
      }),
    );
    // The read at the wait's end finds the budget spent; each PR read's time after the ask.
    let asked: number | undefined;
    const reads: Array<number> = [];
    run.onCall = (_, name) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        if (name === "rerunFailedJobs") asked ??= now;
        if (asked === undefined || name !== "pullRequest") return;
        reads.push(now - asked);
        if (now - asked === 120_000 && reads.filter((t) => t === 120_000).length === 1)
          run.gh.state.budgetNext.push("pullRequest");
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.messages(one, "rerun-failed")).toEqual([
          "GitHub did not start the failed jobs again within 2 minutes",
        ]);
        // The read after the one the budget refused is a poll later, not in the same alarm.
        const at = reads.indexOf(120_000);
        expect(reads[at + 1]).toBe(120_000 + POLL);
        expect(run.rebase.fixes).toEqual([["ci"]]);
      }),
      run.layer,
    );
  });

  it.effect("a rerun's wait another failed read ended steps next in the same alarm", () => {
    const run = Run.onTheLane(
      new Fake((s) => {
        s.addPr(one);
        s.required = ["ci"];
        s.checks.set("ci", "Failed");
        s.actions = true;
        s.rerunNeverStarts = true;
      }),
    );
    // The read at the wait's end fails, the budget not spent; each PR read's time after the ask.
    let asked: number | undefined;
    const reads: Array<number> = [];
    run.onCall = (_, name) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        if (name === "rerunFailedJobs") asked ??= now;
        if (asked === undefined || name !== "pullRequest") return;
        reads.push(now - asked);
        if (now - asked === 120_000 && reads.filter((t) => t === 120_000).length === 1)
          run.gh.state.failNext.push("pullRequest");
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        expect(yield* run.messages(one, "rerun-failed")).toEqual([
          "GitHub did not start the failed jobs again within 2 minutes",
        ]);
        const at = reads.indexOf(120_000);
        expect(reads[at + 1]).toBe(120_000);
        expect(run.rebase.fixes).toEqual([["ci"]]);
      }),
      run.layer,
    );
  });

  it.effect("awaiting checks, fails the step, as any failed read", () => {
    const run = twoPrs("Pending");
    let inChecks = false;
    let spent = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "checks" && args[1] === "pr-1-r1") inChecks = true;
        if (inChecks && !spent && name === "pullRequest" && args[1] === 1) {
          spent = true;
          run.gh.state.budgetNext.push("pullRequest");
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => spent));
        const q = yield* QueueStore;
        // The step failed as a failed read does: counted toward the job's failing bound.
        expect(Option.isSome(yield* q.failingSince("main", one))).toBe(true);
      }),
      run.layer,
    );
  });

  it.effect(
    "on every poll awaiting checks, ejects at the failing bound, and the PR behind runs",
    () => {
      const run = twoPrs("Pending");
      let inChecks = false;
      run.onCall = (_, name, args) =>
        Effect.sync(() => {
          if (name === "checks" && args[1] === "pr-1-r1") inChecks = true;
          if (inChecks && name === "pullRequest" && args[1] === 1)
            run.gh.state.budgetNext.push("pullRequest");
        });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.webhook();
          yield* run.alarms(Effect.sync(() => inChecks));
          run.gh.state.checksOn.set("pr-2-r2", new Map([["ci", "Passed"]]));
          run.gh.state.checksOn.set("pr-2-r1", new Map([["ci", "Passed"]]));
          yield* tickFor(run, 60);
          expect(yield* run.kinds(one)).toContain("ejected");
          expect(run.merged()).toEqual([2]);
        }),
        run.layer,
      );
    },
  );

  it.effect("on every poll fixing, ejects at the failing bound, and the PR behind runs", () => {
    const run = twoPrs("Failed");
    // A rebase a minute until the failing bound, as any job whose reads fail.
    run.rebase.maxRebases = 40;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "checkFailures" && String(args[1]).startsWith("pr-1-"))
          run.gh.state.budgetNext.push("checkFailures");
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        run.gh.state.checksOn.set("pr-2-r2", new Map([["ci", "Passed"]]));
        run.gh.state.checksOn.set("pr-2-r1", new Map([["ci", "Passed"]]));
        yield* tickFor(run, 60);
        expect(yield* run.kinds(one)).toContain("ejected");
        expect(run.merged()).toEqual([2]);
      }),
      run.layer,
    );
  });
});
