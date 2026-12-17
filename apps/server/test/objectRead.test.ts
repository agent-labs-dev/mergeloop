// What a PR's status reads of a repository's object (`objectRead`), over a real repo store: its
// lanes and the PRs' last exits from one transaction, and nothing of another repository's.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { REPO_ID } from "../src/Delivery.ts";
import { FAILING_AFTER, FAILURES } from "../src/Hosted.ts";
import { FAILING, objectRead } from "../src/RepoQueue.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

const lane: Lane.Lane = {
  ...Lane.emptyLane,
  entries: [Schema.decodeUnknownSync(Lane.Entry)({ number: 4, priority: false, state: "Waiting" })],
};

describe("a repository object's read for a PR's status", () => {
  it.effect("is its lanes and the PRs' last exits, from one transaction", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      yield* store.setMeta(REPO_ID, "42");
      yield* store.saveLane("main", lane);
      yield* store.recordExit("main", 8, "merged", "abc", Option.none(), Lane.emptyPrSummary, 1);
      const read = yield* store.transaction(objectRead(42, "o/r", [4, 8]));
      expect(read.lanes.map((l) => [l.repo, l.trunk, l.entries.map((e) => e.number)])).toEqual([
        ["o/r", "main", [4]],
      ]);
      expect(read.exits.map((e) => [e.pr, e.outcome, e.detail])).toEqual([[8, "merged", "abc"]]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("says of each lane that the queue keeps failing, when it does", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      yield* store.setMeta(REPO_ID, "42");
      yield* store.saveLane("main", lane);
      const failure = Object.keys(FAILURES)[0] as keyof typeof FAILURES;
      yield* store.setMeta(FAILING, JSON.stringify({ since: 0, count: FAILING_AFTER, failure }));
      const read = yield* store.transaction(objectRead(42, "o/r", [4]));
      expect(read.lanes.map((l) => l.unavailable)).toEqual([
        `its queue keeps failing, ${FAILING_AFTER} times since 1970-01-01T00:00:00.000Z: ${FAILURES[failure]}`,
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("of an object that never ran is no lane and no exit", () =>
    Effect.gen(function* () {
      const store = yield* Store.RepoStore;
      expect(yield* store.transaction(objectRead(42, "o/r", [4]))).toEqual({
        lanes: [],
        exits: [],
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "refuses a repository id that is not the object's own, as a delivery naming one is",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.RepoStore;
        yield* store.setMeta(REPO_ID, "42");
        yield* store.saveLane("main", lane);
        const refused = yield* Effect.flip(store.transaction(objectRead(43, "o/r", [4])));
        expect(refused.message).toBe("the object holds repository 42, not 43");
      }).pipe(Effect.provide(stores)),
  );
});
