// A merge GitHub has pending, whose run failed once well before: past `JOB_ERRORS_FOR` since, its
// uuid is still polled until GitHub answers, and the merge it answers is recorded as merged.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

describe("a pending merge whose run had an earlier transient error past JOB_ERRORS_FOR", () => {
  it.effect("keepsPollingItsUuidInsteadOfImmediatelyEjectingAnInFlightMerge", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addPr(pr(2));
        s.checks = new Map([["ci", "Pending"]]);
      }),
    );
    let failedCheckOnce = false;
    let failedStatusOnce = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (!failedCheckOnce && name === "checks" && String(args[1]).startsWith("pr-1-")) {
          failedCheckOnce = true;
          run.gh.state.failNext.push("checks");
        }
        if (name === "merge" && args[1] === 1) run.gh.state.mergePending = 3;
        if (!failedStatusOnce && name === "mergeStatus" && args[1] === 1) {
          failedStatusOnce = true;
          run.gh.state.failNext.push("mergeStatus");
        }
      });
    run.at(35 * MIN, (s) => {
      s.checks = new Map([["ci", "Passed"]]);
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            return now >= 37 * MIN && run.merged().includes(pr(2));
          }),
          800,
        );
        const exits1 = (yield* run.exits()).filter(([n]) => n === 1);
        expect(exits1.map(([, o]) => o)).toEqual(["merged"]);
      }),
      run.layer,
    );
  });
});
