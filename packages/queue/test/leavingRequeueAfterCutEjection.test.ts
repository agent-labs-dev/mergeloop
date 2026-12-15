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

describe("F8-510-1: finishLeaving commits before readRepo/requeue touches META.leaving", () => {
  it.effect("keepsEjectionExitWhenRequeueTickCrashesBeforeRepoPartCommit", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.addPr(1);
        s.required = ["ci"];
        s.checks = new Map([["ci", "Failed"]]);
      }),
    );
    let evicted = false;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (!evicted && name === "removeLabel" && args[1] === 1 && args[2] === TRIGGER) {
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

        run.gh.state.push(1, "pr-1-v2");
        run.gh.state.checks = new Map([["ci", "Passed"]]);
        let snapCount = 0;
        let cut2 = false;
        run.onCall = (_, name) =>
          Effect.sync(() => {
            // The tick's commit that holds the re-queue is cut (it reads the snapshot once).
            if (name === "snapshot" && ++snapCount === 1 && !cut2) {
              cut2 = true;
              run.commitFault = run.commits + 1;
            }
          });
        yield* TestClock.adjust(Duration.minutes(2));
        yield* q.wake;
        for (let i = 0; i < 10 && !cut2; i++) {
          yield* stepSafe(run, ["lane:main"]);
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
        }
        expect(cut2).toBe(true);
        run.fault = undefined;
        run.commitFault = undefined;
        run.onCall = undefined;
        yield* run.quiet(200);

        const exits = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ outcome: string }>`SELECT outcome FROM exits WHERE pr = 1 ORDER BY seq`,
        );
        expect(exits.map((e) => e.outcome)).toEqual(["ejected", "merged"]);
        expect((yield* run.kinds(1)).filter((k) => k === "requeued")).toHaveLength(1);
      }),
      run.layer,
    );
  });
});
