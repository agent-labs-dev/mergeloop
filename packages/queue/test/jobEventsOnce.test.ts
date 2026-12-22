// A sandbox job's events, handed to the queue through its door: recorded on the PR's history, each
// once for its key, however often the delivery that tells them is taken.
import { expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Stores } from "../../store/test/support.ts";
import { Queue } from "../src/Queue.ts";
import { Sandbox } from "../src/Sandbox.ts";
import { defaultSettings, FeaturesOff, QueueConfig, Workspace } from "../src/Seams.ts";
import { Fake } from "./support/FakeGitHub.ts";

it.effect("aJobsEventsAreRecordedOnItsPrOnceForTheirKey", () => {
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
    const store = yield* RepoStore;
    const told = [
      { kind: "rebased", message: "onto main" },
      { kind: "spend", message: "a run" },
    ];
    yield* queue.jobEvents(5 as never, told, "job-1:1");
    yield* queue.jobEvents(5 as never, told, "job-1:1");
    yield* queue.jobEvents(5 as never, [told[0] as (typeof told)[0]], "job-1:2");
    const events = yield* store.events(Option.some(5 as never), 10);
    expect(events.map((e) => [e.kind, e.message]).sort()).toEqual(
      [
        ["rebased", "onto main"],
        ["rebased", "onto main"],
        ["spend", "a run"],
      ].sort(),
    );
    expect(yield* store.events(Option.some(6 as never), 10)).toEqual([]);
  }).pipe(Effect.provide(layer));
});
