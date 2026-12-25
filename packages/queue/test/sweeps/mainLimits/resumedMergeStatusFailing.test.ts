// Main's own fault, pinned as an expected failure until it is fixed: a resumed merge whose status
// keeps failing holds its lane without a bound.
// A fix would have to count a resume run's failing status reads toward `JOB_ERRORS_FOR` and free
// the lane past it.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

describe("a ResumeRun hitting MergeTimedOut past JOB_ERRORS_FOR", () => {
  it.effect.fails("ejectsInsteadOfLoopingForever", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addPr(pr(2));
      }),
    );
    const failedUuids = new Set<string>();
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (name === "merge" && args[1] === 1) run.gh.state.mergePending = 1_000_000;
        if (name === "mergeStatus" && args[1] === 1) {
          const uuid = String(args[3]);
          if (!failedUuids.has(uuid)) {
            failedUuids.add(uuid);
            run.gh.state.failNext.push("mergeStatus");
          }
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        const t0 = yield* Clock.currentTimeMillis;
        yield* run.alarms(
          Effect.map(
            Clock.currentTimeMillis,
            (now) => now - t0 >= 120 * MIN || run.merged().includes(pr(2)),
          ),
          5_000,
        );
        expect(run.merged()).toContain(2);
      }),
      run.layer,
    );
  });
});
