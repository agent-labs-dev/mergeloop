import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Evicted, Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;
const stepSafe = (run: Run) =>
  Effect.gen(function* () {
    const q = yield* Queue;
    yield* run.results(q);
    const ex = yield* Effect.exit(q.step());
    if (
      Exit.isFailure(ex) &&
      Result.getOrUndefined(Cause.findDefect(ex.cause)) instanceof Evicted
    ) {
      run.evictions += 1;
    }
  });

describe("F9-545-3: asDecided.snapshot includes PRs with unsettled add(trigger) absent from snap", () => {
  it.effect("doesNotDequeueAndDoubleBillWhenFailedIsRemovedWhileAddTriggerIsPending", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.pr(pr(1)).labels = [FAILED];
        s.push(pr(1), "pr-1-v2");
      }),
    );
    let billed = 0;
    run.billing = {
      gate: () => Effect.succeedNone,
      // Changed from `Effect.sync(() => void (billed += 1))`: the repo's lint refuses an
      // assignment inside an expression.
      queued: () =>
        Effect.sync(() => {
          billed += 1;
        }),
    };
    let hold = true;
    run.review = {
      hold: () => (hold ? Effect.succeedSome({ kind: "reviewing" } as const) : Effect.succeedNone),
    };
    return Effect.provide(
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* store.transaction(store.setLabelHead(pr(1), `retry-checks:${FAILED}`, "pr-1-v0"));
        let failedAdd = false;
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (!failedAdd && name === "addLabel" && args[1] === 1 && args[2] === TRIGGER) {
              failedAdd = true;
              run.gh.state.failNext.push("addLabel");
            }
          });
        const q = yield* Queue;
        yield* TestClock.setTime(20_000);
        yield* q.wake;
        yield* stepSafe(run); // wake
        yield* stepSafe(run); // tick: requeues & bills PR 1; addLabel fails once (backoff 15s)
        expect(failedAdd).toBe(true);

        yield* TestClock.setTime(31_000);
        run.gh.state.pr(pr(1)).labels = [];
        run.gh.state.pr(pr(1)).labelEvents = [
          ...run.gh.state.pr(pr(1)).labelEvents,
          { kind: "unlabeled", label: FAILED, at: 31_000 },
        ];
        yield* q.wake;
        yield* stepSafe(run); // wake
        yield* stepSafe(run); // tick at 31_000: snapshot misses PR 1!

        hold = false;
        yield* run.quiet(200);
        const exits = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ outcome: string }>`SELECT outcome FROM exits WHERE pr = 1 ORDER BY seq`,
        );
        expect(billed).toBe(1);
        expect(exits.map((e) => e.outcome)).toEqual(["merged"]);
      }),
      run.layer,
    );
  });
});
