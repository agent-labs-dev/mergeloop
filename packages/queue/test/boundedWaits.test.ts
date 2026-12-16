// Nothing holds a lane without a bound: the Rust's one, `JOB_ERRORS_FOR`, and a merge's
// `MERGE_PENDING_FOR`, each crossed: nothing ends before it, and the wait ends at it.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Loop } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./support/FakeGitHub.ts";
import { type Env, Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("a wait made permanent, a healthy PR behind it", () => {
  // A stack whose layer GitHub refuses the trigger for good: it never starts, and once the label
  // write is refused for good it leaves, saying which layer.
  it.effect("aStackWhoseLayerLabelIsRefusedLeavesSayingWhich", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1)]);
        s.addPr(pr(3));
        s.failingAlways = ["addLabel"];
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(() => run.gh.state.merged.includes(3), 200);
        yield* run.alarms(
          Effect.map(run.kinds(pr(1)), (k) => k.includes("ejected")),
          2_000,
        );
        // Its comment says so, once its label writes behind it are done with.
        expect((yield* run.messages(pr(1), "ejected")).at(-1)).toContain(
          "refused the `mergeloop` label on #2",
        );
        expect(run.merged()).toEqual([3]);
      }),
      run.layer,
    );
  });
});

/** The time of the alarm before the first check that `seen` holds: what the alarm did, at when. */
const firstAt = (run: Run, seen: Effect.Effect<boolean, unknown, Env>) =>
  Effect.gen(function* () {
    let last = 0;
    let at = -1;
    yield* run.alarms(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (at < 0 && (yield* seen)) at = last;
        last = now;
        return at >= 0;
      }),
      2_000,
    );
    return at;
  });

describe("JOB_ERRORS_FOR", () => {
  // Rust's `JOB_ERRORS_FOR`: a job that keeps failing outside the PR (the sandbox at capacity)
  // stays at the head of its lane, and is ejected at the first try at or past the bound.
  it.effect("ejectsAJobFailingOutsideItsPrAtTheBoundAndNotBefore", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    run.rebase.refuse = "transient";
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        const q = yield* QueueStore;
        const failing = yield* firstAt(
          run,
          Effect.map(q.failingSince("main", pr(1)), Option.isSome),
        );
        const ejected = yield* firstAt(
          run,
          Effect.map(run.kinds(pr(1)), (k) => k.includes("ejected")),
        );
        const bound = Duration.toMillis(Loop.JOB_ERRORS_FOR);
        expect(ejected - failing).toBeGreaterThanOrEqual(bound);
        expect(ejected - failing).toBeLessThanOrEqual(
          bound + Duration.toMillis(Duration.minutes(1)),
        );
        expect((yield* run.messages(pr(1), "ejected")).join()).toContain("the rebase failed");
      }),
      run.layer,
    );
  });
});

describe("MERGE_PENDING_FOR", () => {
  // A merge GitHub keeps pending fails its run at the bound, and not before.
  it.effect("failsAMergeGitHubKeepsPendingAtTheBoundAndNotBefore", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    run.gh.state.mergePending = 1_000_000;
    let asked = -1;
    run.onCall = (_, name) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.sync(() => {
          if (name === "merge" && asked < 0) asked = now;
        }),
      );
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        const q = yield* QueueStore;
        const failed = yield* firstAt(
          run,
          Effect.map(q.failingSince("main", pr(1)), Option.isSome),
        );
        const bound = Duration.toMillis(Loop.MERGE_PENDING_FOR);
        expect(failed - asked).toBeGreaterThanOrEqual(bound);
        expect(failed - asked).toBeLessThanOrEqual(bound + Duration.toMillis(Duration.minutes(1)));
      }),
      run.layer,
    );
  });
});
