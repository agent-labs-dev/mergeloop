import { describe, expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const allExits = (n: number) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql<{
        outcome: string;
        detail: string;
      }>`SELECT outcome, detail FROM exits WHERE pr = ${n} ORDER BY seq`,
  ).pipe(Effect.map((rows) => rows.map((r) => [r.outcome, r.detail] as const)));

describe("F7-510-1: committed leaving intent cannot be overtaken by a merge", () => {
  it.effect("finishesCommittedEjectionInsteadOfMergingThenEjecting", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addForkPr(1);
        s.required = ["ci"];
        s.checks = new Map([["ci", "Failed"]]);
      }),
    );
    run.config = { ...run.config, webhooks: true };
    let evicted = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (!evicted && name === "addLabel" && args[1] === 1 && args[2] === FAILED) {
          evicted = true;
          run.fault = { at: run.calls, when: "before" };
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        yield* run.labeled(1, "pr-1-v0");
        yield* q.wake;
        for (let i = 0; i < 30 && !evicted; i++) {
          yield* run.results(q);
          yield* Effect.exit(q.step());
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
          else yield* TestClock.adjust(Duration.seconds(1));
        }
        expect(evicted).toBe(true);
        run.fault = undefined;
        run.onCall = undefined;
        expect(run.labels(1)).toEqual([TRIGGER]);

        run.gh.state.checks = new Map([["ci", "Passed"]]);
        for (let i = 0; i < 20; i++) {
          yield* run.results(q);
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
          else break;
          yield* Effect.result(q.step());
        }
        expect(run.merged()).toEqual([]);
        expect((yield* allExits(1)).map(([o]) => o)).toEqual(["ejected"]);
      }),
      run.layer,
    );
  });
});
