// Main's own fault, pinned as an expected failure until it is fixed: an active entry whose read
// stops adding up after its job failed is never ejected.
// A fix would have to count the reads that do not add up toward `JOB_ERRORS_FOR` and eject the
// entry past it.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

describe("an active entry whose read stops adding up after its job failed", () => {
  it.effect.fails("startsNoOtherAndIsEjectedAtJobErrorsFor", () => {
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
