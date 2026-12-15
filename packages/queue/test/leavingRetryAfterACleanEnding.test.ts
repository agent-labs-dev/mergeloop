import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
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

describe("F9-545-1: settledBy only matches the effect's own delivery, never an earlier op", () => {
  it.effect("doesNotSettleNewUndeliveredRemovalFromAnEarlierEjectionsEvent", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.addPr(pr(1));
        s.required = ["ci"];
        s.checks = new Map([["ci", "Failed"]]);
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
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        yield* q.wake;
        yield* run.quiet(200);
        expect(billed).toBe(1);
        expect(run.labels(pr(1))).toEqual([FAILED]);

        yield* TestClock.adjust(Duration.minutes(5));
        run.gh.state.pr(pr(1)).labels = [TRIGGER];
        run.gh.state.pr(pr(1)).labelEvents = [
          ...run.gh.state.pr(pr(1)).labelEvents,
          {
            kind: "labeled",
            label: TRIGGER,
            at: yield* Effect.clockWith((c) => c.currentTimeMillis),
          },
        ];
        let failedOnce = false;
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (!failedOnce && name === "removeLabel" && args[1] === 1 && args[2] === TRIGGER) {
              failedOnce = true;
              run.gh.state.failNext.push("removeLabel");
            }
          });
        yield* q.wake;
        for (let i = 0; i < 40; i++) {
          yield* stepSafe(run);
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) {
            yield* TestClock.setTime(
              Math.max(next.value, yield* Effect.clockWith((c) => c.currentTimeMillis)),
            );
          } else {
            yield* TestClock.adjust(Duration.seconds(10));
          }
        }
        const exits = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ outcome: string }>`SELECT outcome FROM exits WHERE pr = 1 ORDER BY seq`,
        );
        expect(billed).toBe(2);
        expect(exits).toHaveLength(2);
      }),
      run.layer,
    );
  });
});
