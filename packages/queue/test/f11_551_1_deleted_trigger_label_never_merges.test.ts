import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { QueueStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("F11-551-1: deleting the trigger label from the repo never merges an unlabelled PR", () => {
  it.effect("doesNotMergePrWhoseTriggerLabelWasDeletedWithoutAnEventAfterDeliveredAdd", () => {
    const run = Run.new(
      new Fake((s) => {
        s.config = Option.some("version: 1\nfix_ci: { enabled: false }\n");
        s.addPr(pr(1));
        s.required = ["ci"];
        s.checks = new Map([["ci", "Failed"]]);
      }),
    );
    let hold = false;
    run.review = {
      hold: () => (hold ? Effect.succeedSome({ kind: "reviewing" } as const) : Effect.succeedNone),
    };
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        yield* q.wake;
        yield* run.quiet(200);
        hold = true;
        run.gh.state.checks = new Map([["ci", "Passed"]]);
        run.gh.state.push(pr(1), "pr-1-v2");
        yield* TestClock.adjust(Duration.minutes(2));
        yield* q.wake;
        for (let i = 0; i < 10; i++) {
          yield* q.step();
          const eff = yield* (yield* QueueStore).labelEffects;
          if (
            eff.some(
              (e) =>
                (e.op as { change: string; label: string }).change === "add" &&
                (e.op as { label: string }).label === TRIGGER &&
                Option.isSome(e.delivered) &&
                Option.isNone(e.settled),
            )
          ) {
            break;
          }
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
        }
        // Repo admin deletes `mergeloop`: removed from labels with NO unlabeled event (count unchanged).
        const p1 = run.gh.state.pr(pr(1));
        (p1.labels as Array<string>).splice(p1.labels.indexOf(TRIGGER), 1);
        hold = false;
        yield* TestClock.adjust(Duration.minutes(2));
        yield* q.wake;
        for (let i = 0; i < 40; i++) {
          yield* run.results(q);
          yield* Effect.ignore(q.step());
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
          else break;
        }
        expect(run.merged()).toEqual([]);
      }),
      run.layer,
    );
  });
});
