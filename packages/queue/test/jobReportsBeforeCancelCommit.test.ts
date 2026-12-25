// A callback may report after the ending step reads the job, before its commit.
import { expect, it } from "@effect/vitest";
import { GitHub } from "@mergeloop/github";
import { Analytics, Pending, Sandbox } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Stores } from "../../store/test/support.ts";

it.effect("a job reporting before its ending commits is never asked to stop", () => {
  const cancelled: Array<string> = [];
  const result = { kind: "error", reason: "runner finished", agentUnavailable: null };
  const env = Layer.mergeAll(
    Stores,
    Analytics.off,
    Layer.succeed(GitHub, {} as GitHub["Service"]),
    Layer.succeed(
      Sandbox,
      Sandbox.of({
        start: () => Effect.succeed(undefined),
        cancel: (id) => Effect.sync(() => void cancelled.push(id)),
        ending: () => Effect.void,
      }),
    ),
  );
  return Effect.gen(function* () {
    const q = yield* QueueStore;
    const store = yield* RepoStore;
    yield* store.transaction(
      q.addJob({ id: "j1", trunk: "main", pr: 1, spec: {}, startedAt: 1, deadline: 100 }),
    );
    const p = new Pending("ending", 100);
    yield* p.endJob("j1", { ...result, reason: "its run ended" });
    // The separate callback request wins the database write before the step commits.
    expect(yield* store.transaction(q.finishJob("j1", result, 99))).toBe(true);
    yield* p.commit(Option.none());
    expect(Option.getOrThrow(Option.getOrThrow(yield* q.job("j1")).result)).toEqual(result);
    expect(cancelled).toEqual([]);
  }).pipe(Effect.provide(env));
});
