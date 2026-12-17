// A stack ejected at the job's error bound whose stack read then keeps failing: the ejection reads
// no stack, as the Rust's ejects at its bound without one (`queue.rs`, `tick_lane`), so it completes
// and the PR behind it merges.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

describe("a stack ejected at the error bound, its stack read failing", () => {
  it.effect("completesItsEjectionWithoutDeadlockingTheLane", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.addPr(pr(3));
      }),
    );
    run.rebase.custom = (job) => {
      run.rebase.rebases = 0;
      return { result: run.rebase.rebase(job, job.task === "rebase" ? job.conflicts : "resolve") };
    };
    let checkFails = 0;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (
          name === "checks" &&
          (String(args[1]).startsWith("pr-1-") || String(args[1]).startsWith("pr-2-"))
        ) {
          checkFails += 1;
          run.gh.state.failNext.push("checks");
        }
        if (checkFails >= 31 && name === "stackLayers" && args[1] === 10) {
          run.gh.state.failNext.push("stackLayers");
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        const t0 = yield* Clock.currentTimeMillis;
        yield* run.alarms(
          Effect.map(
            Clock.currentTimeMillis,
            (now) => now - t0 >= 90 * MIN || run.merged().includes(pr(3)),
          ),
          1_000,
        );
        expect(run.merged()).toContain(3);
      }),
      run.layer,
    );
  });
});
