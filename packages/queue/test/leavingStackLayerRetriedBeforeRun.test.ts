import { describe, expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Evicted, Run } from "./support/Run.ts";

const stepSafe = (run: Run, except: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const q = yield* Queue;
    yield* run.results(q);
    const ex = yield* Effect.exit(q.step(except));
    if (Exit.isFailure(ex)) {
      const defect = Result.getOrUndefined(Cause.findDefect(ex.cause));
      if (defect instanceof Evicted) run.evictions += 1;
    }
  });

describe("F8-510-2: dead stack job ends as leaving even if one unstacked layer re-enqueued", () => {
  it.effect("doesNotCancelUnstackedRetriedLayerWhenDeadStackJobReplays", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.addStack(10, [1, 2], [1, 2]);
        s.required = ["ci"];
        s.checks = new Map([["ci", "Failed"]]);
      }),
    );
    let evicted = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (!evicted && name === "removeLabel" && args[1] === 2 && args[2] === TRIGGER) {
          evicted = true;
          run.commitFault = run.commits + 2;
        }
      });
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        yield* q.wake;
        for (let i = 0; i < 60 && run.evictions === 0; i++) {
          yield* stepSafe(run);
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
          else yield* TestClock.adjust(Duration.seconds(5));
        }
        expect(run.evictions).toBe(1);
        run.commitFault = undefined;
        run.onCall = undefined;

        run.gh.state.pr(1).stack = Option.none();
        run.gh.state.pr(1).labels = [TRIGGER];
        run.gh.state.checks = new Map([["ci", "Passed"]]);
        yield* TestClock.adjust(Duration.minutes(2));
        yield* q.wake;
        yield* stepSafe(run, ["lane:main"]);
        yield* stepSafe(run, ["lane:main"]);
        yield* stepSafe(run, ["tick"]);
        yield* run.quiet(200);

        expect(run.merged()).toEqual([1]);
        const exits2 = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ outcome: string }>`SELECT outcome FROM exits WHERE pr = 2 ORDER BY seq`,
        );
        expect(exits2.map((e) => e.outcome)).toEqual(["ejected"]);
        expect(run.commentsOn(2).at(-1)).toContain("Ejected:");
      }),
      run.layer,
    );
  });
});
