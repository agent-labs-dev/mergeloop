// A recorded lane failure must not hide that the tick ran in the same alarm.
import { expect, it } from "@effect/vitest";
import { Loop, Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake } from "../../../packages/queue/test/support/FakeGitHub.ts";
import { Run, seed } from "../../../packages/queue/test/support/Run.ts";
import { alarmAfter, ranAlarm } from "../src/Hosted.ts";

for (const otherwise of [false, true])
  it.effect(
    `a tick that ${otherwise ? "fails otherwise after" : "succeeds before"} a failed lane clears holds`,
    () => {
      const run = Run.onTheLane(new Fake((s) => s.addPr(1)));
      return Effect.provide(
        Effect.gen(function* () {
          const queue = yield* Queue;
          const q = yield* QueueStore;
          const store = yield* RepoStore;
          // Start a real lane run, then reproduce the missing sandbox job defect.
          yield* seed(q.arm(Loop.TICK, 0));
          yield* queue.step();
          const held = Option.getOrThrow(yield* q.run("main")) as object;
          yield* seed(
            Effect.gen(function* () {
              yield* q.saveRun("main", {
                ...held,
                waiting: { kind: "sandbox", id: "missing", started: false },
              });
              yield* q.arm(Loop.TICK, otherwise ? 1_001 : 1_000);
              yield* q.arm("lane:main", otherwise ? 1_000 : 1_001);
            }),
          );
          if (otherwise) run.gh.state.failNext.push("configFile");
          yield* TestClock.setTime(1_001);
          const ran = yield* ranAlarm(queue);
          expect(ran.kind).toBe("ran");
          // Both wakeups were consumed; the tick was not merely waiting for another alarm.
          expect((yield* q.wakeups).every((w) => w.at > 1_001)).toBe(true);
          expect(Number(Option.getOrElse(yield* store.meta(Loop.META.tickAt), () => "0"))).toBe(
            1_001,
          );
          const was = Option.some({ since: 0, count: 3, failure: "holds" as const });
          expect(alarmAfter(1_001, ran, was).failing).toEqual(Option.none());
        }),
        run.layer,
      );
    },
  );
