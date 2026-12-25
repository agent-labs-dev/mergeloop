import { describe, expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { type Env, Run } from "./support/Run.ts";

const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);
const wake = Effect.flatMap(Queue, (q) => q.wake);

// F6-522-1, as the review wrote it: a PR that leaves its wait for the gate's rows and comes back
// at the same head waits once more, never failed for the wait it left.
describe("a merge that left its wait and came back at the same head", () => {
  it.effect("waitsOnceAgainAfterARequeueAtTheSameHead", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.required = ["ci"];
        s.behind.push("pr-1-v0");
      }),
    );
    let phase = 0;
    run.review = {
      hold: (_s, _stacked, heads, _trunk, step) =>
        Effect.sync(() => {
          const [n, h] = heads[0] ?? [0 as never, ""];
          if (phase === 1) {
            step.decide(n, `first:${h}`);
            step.writeRows(n, Effect.void);
            phase = 2;
          } else if (phase === 3) {
            step.decide(n, `second:${h}`);
            step.writeRows(n, Effect.void);
            phase = 4;
          }
          return Option.none();
        }),
    };
    return against(
      run,
      Effect.gen(function* () {
        const store = yield* Store.RepoStore;
        const q = yield* Queue;
        yield* wake;
        for (let i = 0; i < 30; i++) {
          yield* run.results(q);
          yield* Effect.result(q.step());
          if (Option.isSome((yield* store.loadLane("main")).merging)) break;
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
          else yield* TestClock.adjust(Duration.seconds(1));
        }
        phase = 1;
        yield* Effect.result(q.step());
        // The wait keeps its heads: the run's.
        const waiting = Option.map(
          yield* (yield* Store.QueueStore).run("main"),
          (r) => (r as { waiting?: { waited?: string } }).waiting?.waited,
        );
        expect(waiting).toEqual(Option.some("1@pr-1-v0"));

        run.gh.state.pr(1).labels = [];
        for (let i = 0; i < 10; i++) {
          yield* Effect.result(q.step());
          if ((yield* store.loadLane("main")).entries.length === 0) break;
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
          else yield* TestClock.adjust(Duration.seconds(1));
        }

        run.gh.state.pr(1).labels = ["mergeloop"];
        yield* q.wake;
        for (let i = 0; i < 30; i++) {
          const next = yield* q.nextAlarm;
          if (Option.isSome(next)) yield* TestClock.setTime(next.value);
          yield* run.results(q);
          yield* Effect.result(q.step());
          if (Option.isSome((yield* store.loadLane("main")).merging)) break;
        }
        phase = 3;
        const res = yield* Effect.result(q.step());
        expect(res._tag).toBe("Success");
      }),
    );
  });
});
