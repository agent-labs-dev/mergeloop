import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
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

describe("F9-545-6: an evicted write retried >2s later never opposes our later opposite op", () => {
  it.effect("doesNotCancelRequeuedPrWhenPriorRemoveEvictedAfterGitHubTookIt", () => {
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
        let stage = 0;
        run.onCall = (n, name, args) =>
          Effect.sync(() => {
            if (stage === 0 && name === "removeLabel" && args[1] === 1 && args[2] === TRIGGER) {
              stage = 1;
              run.gh.state.failNext.push("removeLabel");
            } else if (
              stage === 2 &&
              name === "removeLabel" &&
              args[1] === 1 &&
              args[2] === TRIGGER
            ) {
              stage = 3;
              run.fault = { at: n, when: "after" };
            }
          });
        yield* q.wake;
        for (let i = 0; i < 30 && stage < 1; i++) {
          yield* stepSafe(run);
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
        }
        yield* TestClock.adjust(Duration.seconds(5));
        run.gh.state.push(pr(1), "pr-1-v2");
        run.gh.state.checks = new Map([["ci", "Passed"]]);
        yield* q.wake;
        for (let i = 0; i < 6; i++) {
          yield* stepSafe(run);
          const now = yield* Effect.clockWith((c) => c.currentTimeMillis);
          const next = yield* q.nextAlarm;
          if (Option.isSome(next) && next.value <= now + 5_000) {
            yield* TestClock.setTime(Math.max(now, next.value));
          }
        }
        stage = 2;
        yield* TestClock.adjust(Duration.seconds(20));
        yield* stepSafe(run);
        expect(stage).toBe(3);
        run.fault = undefined;
        yield* TestClock.adjust(Duration.seconds(3));
        yield* run.quiet(200);

        expect(run.merged()).toEqual([1]);
        expect(run.commentsOn(pr(1)).filter((c) => c.includes("label was removed"))).toEqual([]);
        expect((yield* run.kinds(pr(1))).filter((k) => k === "requeued")).toHaveLength(1);
      }),
      run.layer,
    );
  });
});
