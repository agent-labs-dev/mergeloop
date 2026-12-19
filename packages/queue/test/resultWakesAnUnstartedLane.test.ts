// A job's result wakes its lane whether or not the step that started the job committed: the job
// reports once it ran, and its start's step may have been cut short after the sandbox took it.
import { expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { QueueStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Stores } from "../../store/test/support.ts";
import { laneKey } from "../src/Loop.ts";
import { Queue, RESULTS } from "../src/Queue.ts";
import { Sandbox } from "../src/Sandbox.ts";
import { defaultSettings, FeaturesOff, QueueConfig, Workspace } from "../src/Seams.ts";
import { Fake } from "./support/FakeGitHub.ts";

it.effect("aResultWakesTheLaneOfAJobWhoseStartDidNotCommit", () => {
  const env = Layer.mergeAll(
    new Fake().layer(),
    FeaturesOff,
    QueueConfig.layer(),
    Workspace.layer(defaultSettings()),
    Layer.succeed(
      Sandbox,
      Sandbox.of({
        start: () => Effect.succeed(undefined),
        cancel: () => Effect.void,
        ending: () => Effect.void,
      }),
    ),
  );
  const layer = Queue.layer(Option.getOrThrow(RepoName.parse("o/r"))).pipe(
    Layer.provideMerge(env),
    Layer.provideMerge(Stores),
  );
  return Effect.gen(function* () {
    const queue = yield* Queue;
    const q = yield* QueueStore;
    const now = yield* Clock.currentTimeMillis;
    yield* q.addJob({
      id: "j",
      trunk: "main",
      pr: 1,
      spec: {},
      startedAt: now,
      deadline: now + 2_400_000,
    });
    // The step that started it was cut short: its run still waits to start it, a poll on.
    yield* q.saveRun("main", {
      kind: "job",
      waiting: { kind: "sandbox", id: "j", started: false },
    });
    yield* q.arm(laneKey("main"), now + 60_000);
    yield* queue.jobFinished("j", { kind: "error", reason: "stopped", agentUnavailable: null });
    const ran = yield* queue.step();
    expect(Option.map(ran, (r) => r.key)).toEqual(Option.some(RESULTS));
    const lane = (yield* q.wakeups).find((w) => w.key === laneKey("main"));
    expect(lane?.at).toBe(now);
  }).pipe(Effect.provide(layer));
});
