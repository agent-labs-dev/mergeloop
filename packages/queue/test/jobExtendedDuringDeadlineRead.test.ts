// A runner may extend an open job while its lane is reading the old deadline.
import { expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("an extension committed before a timeout's commit keeps the job running", () => {
  const run = Run.new(
    new Fake((s) => {
      s.addPr(1);
      s.required = ["ci"];
      s.strict = true;
      s.behind.push("pr-1-v0");
    }),
  );
  run.rebase.delay = Duration.minutes(60);
  let queue: Queue["Service"] | undefined;
  let extended: string | undefined;
  run.queueStore = (q) => ({
    job: (id) =>
      Effect.gen(function* () {
        const before = yield* q.job(id);
        const now = yield* Clock.currentTimeMillis;
        if (
          queue !== undefined &&
          extended === undefined &&
          Option.exists(before, (j) => Option.isNone(j.result) && j.deadline <= now)
        ) {
          extended = id;
          // A callback request runs after the read and before the lane decides and commits.
          yield* Effect.orDie(queue.jobExtended(id, now + 40 * 60_000));
          expect(Option.getOrThrow(yield* q.job(id)).deadline).toBe(now + 40 * 60_000);
        }
        return before;
      }),
  });
  return Effect.gen(function* () {
    queue = yield* Queue;
    yield* queue.wake;
    yield* run.alarms(
      Effect.map(Clock.currentTimeMillis, (now) => now >= 75 * 60_000),
      5_000,
    );
    expect(extended).toBeDefined();
    expect(run.rebase.cancelled).toEqual([]);
    expect(run.merged()).toEqual([1]);
  }).pipe(Effect.provide(run.layer));
});
