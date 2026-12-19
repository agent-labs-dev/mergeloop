// Getting ready holds a PR by every layer of the unit it asked a job on. Stack 10 of PRs 1 and 2 on
// `release` is held while getting ready rebases it, and the job's stop is refused. PR 1, taken off
// the stack and retargeted to `main`, waits there until that job is over: no second job works on
// its branch while the first may still run.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("a layer moved off a stack getting ready", () => {
  it.effect("gets no job on another trunk while the stack's job may still run", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addBranch("release");
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.pr(1).baseRefName = "release";
        s.pr(1).stack = Option.some({ number: pr(10), baseRefName: "release" });
        s.pr(2).stack = Option.some({ number: pr(10), baseRefName: "release" });
        s.pr(2).conflicting = true;
        s.required = ["ci"];
        s.checks.set("ci", "Passed");
      }),
    ).jobsBesideTheLane(true);
    run.rebase.stopsRefused = 1_000;
    // Each job, by trunk, unit and layers, and when it started.
    const jobs: Array<{ at: number; what: string }> = [];
    let first: string | undefined;
    run.rebase.custom = (j) => {
      jobs.push({
        at: Date.now(),
        what: `${j.trunk} ${j.number} ${j.layers.map((l) => l.number)}`,
      });
      run.gh.state.pr(pr(2)).conflicting = false;
      // The stack's own never reports, and its stop is never taken: it may run until its deadline.
      run.rebase.lost = first === undefined;
      if (first === undefined) first = j.id;
      return { result: run.rebase.rebase(j, "resolve") };
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => first !== undefined));
        const started = jobs.length;
        // PR 1 off the stack, alone on main.
        const s = run.gh.state;
        s.pr(1).stack = Option.none();
        s.pr(1).baseRefName = "main";
        s.stacks.set(pr(10), [pr(2)]);
        s.pr(2).baseRefName = "release";
        for (let i = 0; i < 30; i++) {
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tryTick();
        }
        const onPr1 = jobs
          .slice(started)
          .filter((j) => j.what.split(" ")[2]?.split(",").includes("1"));
        expect(onPr1, "no job on PR 1 while the stack's may run").toEqual([]);
        expect(run.merged()).not.toContain(1);
      }),
      run.layer,
    );
  });
  it.effect("gets no job for a stack it was stacked into while its own job may still run", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.pr(1).conflicting = true;
        s.required = ["ci"];
        s.checks.set("ci", "Passed");
      }),
    ).jobsBesideTheLane(true);
    run.rebase.stopsRefused = 1_000;
    const jobs: Array<string> = [];
    let first: string | undefined;
    run.rebase.custom = (j) => {
      jobs.push(`${j.number} ${j.layers.map((l) => l.number)}`);
      run.gh.state.pr(pr(1)).conflicting = false;
      run.rebase.lost = first === undefined;
      if (first === undefined) first = j.id;
      return { result: run.rebase.rebase(j, "resolve") };
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(Effect.sync(() => first !== undefined));
        const started = jobs.length;
        // PR 2 stacked onto PR 1: stack 10.
        const s = run.gh.state;
        s.addPr(pr(2));
        s.pr(2).baseRefName = s.pr(1).headRefName;
        s.stacks.set(pr(10), [pr(1), pr(2)]);
        s.pr(1).stack = Option.some({ number: pr(10), baseRefName: "main" });
        s.pr(2).stack = Option.some({ number: pr(10), baseRefName: "main" });
        for (let i = 0; i < 30; i++) {
          yield* TestClock.adjust(Duration.minutes(1));
          yield* run.tryTick();
        }
        expect(jobs.slice(started), "no job on stack 10 while PR 1's may run").toEqual([]);
        expect(run.merged()).not.toContain(1);
      }),
      run.layer,
    );
  });
});
