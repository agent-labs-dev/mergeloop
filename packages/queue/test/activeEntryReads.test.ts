// A lane's active entry is never held out of a tick (`readRepo`): a read of it that fails fails
// the lane's part of the tick, as main's tick fails on it, and one that disagrees is read as main
// reads it. A sample of `activeEntryPhases`, whose every case runs in the sweeps; and the
// reviewer's cases.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { CASES } from "./support/activeEntryPhases.ts";
import { FAILED, Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

const SAMPLE = [
  "job: the read fails",
  "merge asked: the read lists one layer",
  "resume: the read miscounts",
];

describe("a lane whose active entry is read wrongly for a tick", () => {
  for (const [name, run] of CASES.filter(([name]) => SAMPLE.includes(name))) it.effect(name, run);
});

describe("a stack whose merge was asked, its layers' read failing once", () => {
  it.effect("staysQueuedInsteadOfBeingFalselyDequeued", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.addPr(pr(3));
      }),
    );
    let mergeAsked = false;
    let failedStack = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (!mergeAsked && name === "merge" && args[1] === 2) {
          mergeAsked = true;
          run.gh.state.failNext.push("merge");
        }
        if (mergeAsked && !failedStack && name === "stackLayers" && args[1] === 10) {
          failedStack = true;
          run.gh.state.failNext.push("stackLayers");
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => run.merged().includes(pr(1)) && run.merged().includes(pr(3)), 600);
        expect((yield* run.exits()).filter(([n]) => n === 1).map(([, o]) => o)).toEqual(["merged"]);
        expect(run.merged()).toEqual([1, 2, 3]);
      }),
      run.layer,
    );
  });
});

describe("an active entry read wrongly while another PR retargets", () => {
  it.effect("isNotMutatedByTheOtherPrsRestart", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addBranch("release");
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addPr(pr(1));
        s.addPr(pr(2));
        s.checks = new Map([["ci", "Pending"]]);
      }),
    );
    let failed1 = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (!failed1 && name === "checks" && String(args[1]).startsWith("pr-1-")) {
          failed1 = true;
          run.gh.state.failNext.push("checks");
          run.gh.state.miscounted.set(pr(1), 1_000_000);
        }
      });
    run.at(5 * MIN, (s) => {
      s.retarget(pr(2), "release");
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (now) => now >= 10 * MIN),
          300,
        );
        const lane = yield* (yield* RepoStore).loadLane("main");
        expect(lane.entries.find((e) => e.number === 1)?.state.kind).toBe("active");
      }),
      run.layer,
    );
  });
});

describe("an active entry whose read stops adding up after its job failed", () => {
  it.effect("startsNoOtherAndIsEjectedAtJobErrorsFor", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addPr(pr(2));
        s.checks = new Map([["ci", "Pending"]]);
      }),
    );
    let failed1 = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (!failed1 && name === "checks" && String(args[1]).startsWith("pr-1-")) {
          failed1 = true;
          run.gh.state.failNext.push("checks");
          run.gh.state.miscounted.set(pr(1), 1_000_000);
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        const t0 = yield* Clock.currentTimeMillis;
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (now) => now - t0 >= 45 * MIN),
          600,
        );
        const lane = yield* (yield* RepoStore).loadLane("main");
        expect(lane.entries.filter((e) => e.state.kind === "active")).toHaveLength(1);
        expect((yield* run.exits()).some(([p]) => p === 1)).toBe(true);
      }),
      run.layer,
    );
  });
});

describe("a lane's active entry, its run failed", () => {
  // Its run failed and its read stops adding up: the lane starts no other entry.
  it.effect("startsNoOtherWhenItsReadStopsAddingUp", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addPr(pr(2));
        s.checks = new Map([["ci", "Pending"]]);
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(run.kinds(pr(1)), (k) => k.includes("published")),
          200,
        );
        run.gh.state.miscounted.set(pr(1), 1_000_000);
        run.gh.state.failNext.push("checks");
        let n = 0;
        yield* run.alarms(() => n++ >= 20, 30);
        const lane = yield* (yield* RepoStore).loadLane("main");
        expect(lane.entries.filter((e) => e.state.kind === "active").map((e) => e.number)).toEqual([
          1,
        ]);
        const asides = yield* run.messages(pr(2), "set-aside");
        expect(asides.join()).not.toContain("more than one active");
        expect(run.labels(pr(2))).not.toContain(FAILED);
      }),
      run.layer,
    );
  });
});
