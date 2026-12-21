// An author's retry of a review's given-up post (`retryPostForAuthor`): the post owed again, the
// review as it concluded, and one line said on the PR's activity under a key of its own, which no
// line of the post itself shares.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { postKey, postRetryKey } from "../src/Keys.ts";
import { retryForAuthor, retryPostForAuthor } from "../src/Retry.ts";

const T0 = 1_000_000;
const PR = 7 as PrNumber;
const HEAD = "a".repeat(40);
const stores = Layer.mergeAll(Store.ReviewStore.layer, Store.RepoStore.layer).pipe(
  Layer.provideMerge(Layer.effectDiscard(Store.Migrations.migrate)),
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

/** A review of `HEAD` that sent changes back, its post given up. */
const givenUp = Effect.gen(function* () {
  const store = yield* Store.ReviewStore;
  const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
  const c = Option.getOrThrow(yield* store.claimReview(600_000, T0));
  yield* store.concludeReview(
    c.id,
    { kind: "claim", claim: c.claim },
    {
      kind: "done",
      done: {
        status: "changes",
        error: Option.none(),
        refused: false,
        ranOut: Option.none(),
        summary: "s",
        findings: [],
        asked: [],
      },
      settles: [],
    },
    T0,
  );
  expect(yield* store.postDone(r.id, 1, T0 + 1, "given_up")).toBe(true);
  return r.id;
});

const exec = (statement: string, ...params: ReadonlyArray<string | number>) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement, params));

describe("a given-up post owed again by its author", () => {
  it.effect(
    "owed again, said once under its own key; a later give-up of the same round said beside it, both kept",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const repo = yield* Store.RepoStore;
        const id = yield* givenUp;
        yield* TestClock.setTime(T0 + 5);
        expect(yield* retryPostForAuthor(PR, HEAD, "main", 3)).toEqual({
          kind: "done",
          end: 1,
          round: 1,
        });
        const [due] = yield* store.postsDue;
        expect(due).toMatchObject({ review: id, end: 1, round: 1 });
        // Its post's own line of that round, given up again.
        yield* Store.postDoneSaying(store, repo)(
          id,
          1,
          T0 + 9,
          {
            pr: PR,
            kind: "review-post-given-up",
            message: "given up again",
            key: postKey(id, 1, 1),
          },
          "given_up",
        );
        const lines = yield* repo.events(Option.some(PR), 10);
        expect(lines.map((e) => e.kind)).toEqual(["review-post-given-up", "review-post-retried"]);
        // Each under its own key, the retry's never the post's.
        expect(yield* repo.recordedAt(postRetryKey(id, 1, 1))).toEqual(Option.some(T0 + 5));
        expect(yield* repo.recordedAt(postKey(id, 1, 1))).toEqual(Option.some(T0 + 9));
        expect(lines[1]?.message).toBe(
          `its author asked for the post of the review of \`${HEAD.slice(0, 7)}\` again`,
        );
        expect(postRetryKey(id, 1, 1)).toBe(`review-post-retry:${id}:end:1:round:1`);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("a review made for another branch: changed, nothing written", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const repo = yield* Store.RepoStore;
      const id = yield* givenUp;
      expect(yield* retryPostForAuthor(PR, HEAD, "release", 3)).toEqual({ kind: "changed" });
      expect(Option.getOrThrow(yield* store.review(id)).postEnded).toBe("given_up");
      expect(yield* repo.events(Option.some(PR), 10)).toEqual([]);
      // Its failed review is not run again for that branch either.
      yield* exec("UPDATE reviews SET status = 'failed', error = 'lost' WHERE id = ?", id);
      expect(yield* retryForAuthor(PR, HEAD, "release", 3)).toBe(false);
      expect(yield* retryForAuthor(PR, HEAD, "main", 3)).toBe(true);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("no review of the head: changed, nothing written", () =>
    Effect.gen(function* () {
      const repo = yield* Store.RepoStore;
      expect(yield* retryPostForAuthor(PR, HEAD, "main", 3)).toEqual({ kind: "changed" });
      expect(yield* repo.events(Option.some(PR), 10)).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );
});
