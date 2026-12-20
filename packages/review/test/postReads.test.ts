// What the post of a review reads (`Posting.ts`), over the real store and a fake GitHub that logs
// each read: whether the review is the PR's newest, from GitHub's head and the store's review of
// it; the threads before the reviews; whether this end's review is posted; and the plan's input.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName } from "@mergeloop/core";
import type { CommentedThread } from "@mergeloop/github";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { postMark } from "../src/Post.ts";
import { postedAlready, readPost } from "../src/Posting.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const T0 = 1_000_000;
const PR = 7 as PrNumber;
const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const A = "a".repeat(40);
const B = "b".repeat(40);

/** GitHub as the post reads it: the PR's head, its threads, MergeLoop's reviews, its first file. */
const world = (o: {
  head: string;
  threads?: ReadonlyArray<CommentedThread>;
  reviews?: ReadonlyArray<string>;
}) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const reads: Array<string> = [];
    const read = <A>(name: string, a: A) =>
      Effect.sync(() => {
        reads.push(name);
        return a;
      });
    const read$ = readPost({
      repo: REPO,
      mention: "@mergeloop",
      store,
      pull: (pr) =>
        read(`pull ${pr}`, {
          head: o.head,
          fork: false,
          base: "main",
          trunk: "main",
          private: false,
          changedFiles: 1,
        }),
      threads: (pr) => read(`threads ${pr}`, o.threads ?? []),
      ourReviews: (pr) => read(`reviews ${pr}`, o.reviews ?? []),
      firstFile: (pr) => read(`first file ${pr}`, Option.some("src/a.rs")),
    });
    return { store, reads, read: read$ };
  });

const start = (head: string) =>
  Effect.flatMap(Store.ReviewStore, (s) =>
    s.startReview(PR, head, Option.none(), Option.none(), T0),
  );

describe("the post of the PR's newest review", () => {
  it.effect("reads the threads, then the reviews, then the first file, into the plan's input", () =>
    Effect.gen(function* () {
      const r = yield* start(A);
      const opened: CommentedThread = {
        id: "T1",
        resolved: false,
        commentId: 11,
        comments: [{ body: `a finding\n${postMark(r.id, 1)}`, ours: true }],
      };
      const w = yield* world({ head: A, threads: [opened] });
      const read = yield* w.read({ review: r.id, end: 1 });
      expect(w.reads).toEqual(["pull 7", "threads 7", "reviews 7", "first file 7"]);
      const review = Option.getOrThrow(yield* w.store.review(r.id));
      expect(read).toEqual({
        kind: "ready",
        review,
        input: {
          review,
          end: 1,
          repo: REPO,
          number: PR,
          mention: "@mergeloop",
          threads: [opened],
          // A thread this end's review opened: the review is posted.
          posted: true,
          newest: true,
          firstFile: Option.some("src/a.rs"),
        },
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("of another end, or with no mark, is not posted", () =>
    Effect.gen(function* () {
      const r = yield* start(A);
      const w = yield* world({ head: A, reviews: [`said\n${postMark(r.id, 1)}`] });
      const read = yield* w.read({ review: r.id, end: 2 });
      expect(read.kind === "ready" && read.input.posted).toBe(false);
    }).pipe(Effect.provide(stores)),
  );
});

describe("the post of a review no longer the PR's newest", () => {
  it.effect(
    "where a newer head was pushed before its review exists: superseded, read no further",
    () =>
      Effect.gen(function* () {
        const r = yield* start(A);
        const w = yield* world({ head: B });
        const review = Option.getOrThrow(yield* w.store.review(r.id));
        expect(yield* w.read({ review: r.id, end: 1 })).toEqual({ kind: "superseded", review });
        expect(w.reads).toEqual(["pull 7"]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "where a newer head has its review: superseded; forced back to its head: the newest again",
    () =>
      Effect.gen(function* () {
        const older = yield* start(A);
        const newer = yield* start(B);
        expect(newer.id).toBeGreaterThan(older.id);
        const atB = yield* world({ head: B });
        expect((yield* atB.read({ review: older.id, end: 1 })).kind).toBe("superseded");
        expect((yield* atB.read({ review: newer.id, end: 1 })).kind).toBe("ready");
        // A force-push back to the older head: its review is that head's again.
        const atA = yield* world({ head: A });
        expect((yield* atA.read({ review: older.id, end: 1 })).kind).toBe("ready");
        expect((yield* atA.read({ review: newer.id, end: 1 })).kind).toBe("superseded");
      }).pipe(Effect.provide(stores)),
  );

  it.effect("a review not in the store: missing, nothing read", () =>
    Effect.gen(function* () {
      const w = yield* world({ head: A });
      expect(yield* w.read({ review: 99, end: 1 })).toEqual({ kind: "missing" });
      expect(w.reads).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );
});

describe("whether this end's review is posted", () => {
  const mark = postMark(12, 2);
  const thread = (first: string, ours: boolean, reply?: string): CommentedThread => ({
    id: "T",
    resolved: false,
    commentId: 1,
    comments: [
      { body: first, ours },
      ...(reply === undefined ? [] : [{ body: reply, ours: true }]),
    ],
  });

  it("is a review of MergeLoop's ending in its mark, past whitespace after it", () => {
    expect(postedAlready(mark, [], [`said\n${mark}\n \r\n`])).toBe(true);
    expect(postedAlready(mark, [], [`said ${mark} and more`])).toBe(false);
    expect(postedAlready(mark, [], [`said\n${postMark(12, 1)}`])).toBe(false);
    expect(postedAlready(mark, [], [])).toBe(false);
  });

  it("is a thread MergeLoop started ending in its mark: its review went out with it", () => {
    expect(postedAlready(mark, [thread(`a finding\n${mark}\n`, true)], [])).toBe(true);
    // A thread a person started, or one this end only replied in, is not the review.
    expect(postedAlready(mark, [thread(`a finding\n${mark}`, false)], [])).toBe(false);
    expect(postedAlready(mark, [thread("a finding", true, `still holds\n${mark}`)], [])).toBe(
      false,
    );
  });
});
