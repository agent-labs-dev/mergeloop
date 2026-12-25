// A job its run ended without is asked to stop only once that ending has committed: a step whose
// commit fails asks nothing, and its replay, committed, asks once. A job that reported is not asked.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { GitHub } from "@mergeloop/github";
import { Analytics, Pending, Sandbox } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

const NOW = 1_800_000_000_000;
const ENDED = { kind: "error", reason: "its run ended", agentUnavailable: null };

/** The stores, a sandbox that records each cancel, and a commit that fails while `failing`. */
const world = () => {
  const cancelled: Array<string> = [];
  const failing = { on: false };
  const sandbox = Layer.succeed(
    Sandbox,
    Sandbox.of({
      start: () => Effect.die("no job starts here"),
      cancel: (id) => Effect.sync(() => void cancelled.push(id)),
      ending: () => Effect.void,
    }),
  );
  const repoStore = Layer.effect(
    Store.RepoStore,
    Effect.map(Store.RepoStore, (store) =>
      Store.RepoStore.of({
        ...store,
        transaction: (body) =>
          failing.on ? Effect.die(new Error("evicted at the commit")) : store.transaction(body),
      }),
    ),
  ).pipe(Layer.provide(Store.layer));
  const layer = Layer.mergeAll(repoStore, Store.QueueStore.layer, Analytics.off, sandbox).pipe(
    Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
  );
  return { cancelled, failing, layer };
};

const added = (id: string) =>
  Effect.flatMap(Store.QueueStore, (q) =>
    q.addJob({ id, trunk: "main", pr: 1, spec: {}, startedAt: NOW, deadline: NOW + 1 }),
  );

const github = {} as GitHub["Service"];

describe("a job its run ended without", () => {
  it.effect("is asked to stop only once its ending commits", () => {
    const w = world();
    return Effect.gen(function* () {
      yield* added("j1");
      const ending = () => {
        const p = new Pending("k", NOW);
        p.finishJob("j1", ENDED);
        return p.commit(Option.none());
      };
      w.failing.on = true;
      const cut = yield* Effect.exit(ending());
      expect(Exit.isFailure(cut)).toBe(true);
      expect(w.cancelled).toEqual([]);
      w.failing.on = false;
      yield* ending();
      expect(w.cancelled).toEqual(["j1"]);
    }).pipe(Effect.provide(Layer.succeed(GitHub, github)), Effect.provide(w.layer));
  });

  it.effect("that had reported, or was answered at its start, is never asked", () => {
    const w = world();
    return Effect.gen(function* () {
      yield* added("j1");
      const p = new Pending("k", NOW);
      p.finishJob("j1", ENDED, false);
      yield* p.commit(Option.none());
      expect(w.cancelled).toEqual([]);
    }).pipe(Effect.provide(Layer.succeed(GitHub, github)), Effect.provide(w.layer));
  });
});
