import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("F11-545-1: units overlapping a read.left staying entry never fire wholeEndings", () => {
  it.effect("doesNotBrickMainLaneWhenUnreadStackLayerUnstacksIntoForkStack", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(20), [pr(11), pr(12)], [pr(11)]);
      }),
    );
    let hold = true;
    run.review = {
      hold: () => (hold ? Effect.succeedSome({ kind: "reviewing" } as const) : Effect.succeedNone),
    };
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        const fail12Add = true;
        let fail12Pull = false;
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (fail12Add && name === "addLabel" && args[1] === 12) {
              run.gh.state.failNext.push("addLabel");
            }
            if (fail12Pull && name === "pullRequest" && args[1] === 12) {
              run.gh.state.failNext.push("pullRequest");
            }
          });
        yield* q.wake;
        for (let i = 0; i < 6; i++) {
          yield* Effect.ignore(q.step());
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
          if ((yield* (yield* RepoStore).loadLane("main")).entries.length > 0) break;
        }
        run.gh.state.stacks.set(pr(20), [pr(12)]);
        run.gh.state.addForkPr(pr(14));
        run.gh.state.pr(pr(14)).baseRefName = run.gh.state.pr(pr(11)).headRefName;
        run.gh.state.pr(pr(14)).stack = Option.some({ number: pr(30), baseRefName: "main" });
        run.gh.state.pr(pr(11)).stack = Option.some({ number: pr(30), baseRefName: "main" });
        run.gh.state.stacks.set(pr(30), [pr(11), pr(14)]);
        fail12Pull = true;
        hold = false;
        run.gh.state.addPr(pr(40));
        for (let i = 0; i < 15; i++) {
          yield* TestClock.adjust(Duration.minutes(2));
          yield* run.results(q);
          yield* Effect.result(q.step());
        }
        expect(run.merged()).toEqual([40]);
      }),
      run.layer,
    );
  });
});
