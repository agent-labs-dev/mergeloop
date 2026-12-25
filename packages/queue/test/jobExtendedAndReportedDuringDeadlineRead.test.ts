// An extension supersedes a stale timeout even if its result arrives before the commit too.
import { expect, it } from "@effect/vitest";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

it.effect("an extended job reporting before the stale timeout commits keeps its run", () => {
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
          yield* Effect.orDie(queue.jobExtended(id, now + 40 * 60_000));
          const completion = run.rebase.completions.find((c) => c.id === id);
          if (completion === undefined) return yield* Effect.die("job has no scripted result");
          yield* Effect.orDie(queue.jobFinished(id, completion.result));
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
    expect(yield* run.kinds(1)).toEqual(["enqueued", "rebasing", "published", "merged"]);
    expect(run.rebase.started).toEqual([extended]);
    expect(run.rebase.cancelled).toEqual([]);
    expect(run.merged()).toEqual([1]);
  }).pipe(Effect.provide(run.layer));
});
