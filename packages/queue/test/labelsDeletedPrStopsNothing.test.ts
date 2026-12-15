import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { FAILED, Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("F10-551-2: a deleted PR with an unsettled add never bricks the repository", () => {
  it.effect("mergesOtherPrsWhenAnEjectedPrWithPendingAddIsDeleted", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.addPr(pr(1));
        s.required = ["ci"];
        s.checks = new Map([["ci", "Failed"]]);
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        let failedAdd = false;
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (!failedAdd && name === "addLabel" && args[1] === 1 && args[2] === FAILED) {
              failedAdd = true;
              run.gh.state.failNext.push("addLabel");
            }
          });
        yield* q.wake;
        for (let i = 0; i < 20 && !failedAdd; i++) {
          yield* run.results(q);
          yield* Effect.ignore(q.step());
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
        }
        run.gh.state.prs.delete(pr(1));
        run.gh.state.checks = new Map([["ci", "Passed"]]);
        run.gh.state.addPr(pr(2));
        yield* TestClock.adjust(Duration.minutes(2));
        yield* q.wake;
        for (let i = 0; i < 30; i++) {
          yield* run.results(q);
          yield* Effect.ignore(q.step());
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
          else yield* TestClock.adjust(Duration.minutes(1));
        }
        expect(run.merged()).toEqual([2]);
      }),
      run.layer,
    );
  });
});
