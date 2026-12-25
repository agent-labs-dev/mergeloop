// A stack ejected at the job's error bound whose stack read then keeps failing: the ejection goes
// ahead on the stack the run holds, as the Rust's ejects at its bound without reading the stack
// (`queue.rs`, `tick_lane`), so it completes and the PR behind it merges. A read that answers is
// judged as before: a stack that changed restarts its job, whatever ended it.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

describe("a stack ejected at the error bound, its stack read failing", () => {
  it.effect("completesItsEjectionWithoutDeadlockingTheLane", () => {
    const run = Run.onTheLane(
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

describe("a stack whose rebase failed, its stack read answering, unchanged from before", () => {
  it.effect("aLayerUnstackedRestartsTheStackAndMergesOnItsOwn", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
      }),
    );
    let unstacked = false;
    run.rebase.custom = (job) => {
      if (job.number === 10 && !unstacked) {
        unstacked = true;
        // The author unstacks #2 while the rebase runs; the stack's read answers [1].
        run.gh.state.stacks.set(pr(10), [pr(1)]);
        run.gh.state.pr(pr(2)).stack = Option.none();
        run.gh.state.pr(pr(2)).baseRefName = "main";
        return {
          result: {
            kind: "event",
            event: {
              kind: "RebaseFailed",
              reason: "conflict",
              heads: run.gh.fetched([pr(1), pr(2)]),
            },
          },
        };
      }
      return { result: run.rebase.rebase(job, job.task === "rebase" ? job.conflicts : "resolve") };
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.gen(function* () {
            const ejected = (yield* run.exits()).some(([n, o]) => n === 2 && o === "ejected");
            return ejected || run.merged().includes(pr(2));
          }),
          200,
        );
        expect(run.merged()).toContain(2);
        expect(yield* run.kinds(pr(2))).not.toContain("ejected");
      }),
      run.layer,
    );
  });

  it.effect("aLayerAddedRestartsTheStackWithNoEjection", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
      }),
    );
    let added = false;
    run.rebase.custom = (job) => {
      if (job.number === 10 && !added) {
        added = true;
        // Labeled #3 joins the stack while the rebase runs; the stack's read answers [1, 2, 3].
        run.gh.state.addPr(pr(3));
        run.gh.state.pr(pr(3)).stack = Option.some({ number: pr(10), baseRefName: "main" });
        run.gh.state.pr(pr(3)).baseRefName = "pr-2";
        run.gh.state.stacks.set(pr(10), [pr(1), pr(2), pr(3)]);
        return {
          result: {
            kind: "event",
            event: {
              kind: "RebaseFailed",
              reason: "conflict",
              heads: run.gh.fetched([pr(1), pr(2)]),
            },
          },
        };
      }
      return { result: run.rebase.rebase(job, job.task === "rebase" ? job.conflicts : "resolve") };
    };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => run.merged().includes(pr(3)), 200);
        expect(yield* run.kinds(pr(1))).not.toContain("ejected");
        expect(yield* run.kinds(pr(2))).not.toContain("ejected");
      }),
      run.layer,
    );
  });
});
