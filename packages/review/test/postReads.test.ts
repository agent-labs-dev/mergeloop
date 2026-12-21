// What the post of a review reads (`Posting.ts`), over the real store and a fake GitHub that logs
// each read: whether the post is still owed for its end; whether the review is the PR's newest,
// from GitHub's head (a fork's from its pull ref) and the store's review of it; the threads
// before the reviews; whether this end's review is posted; and the plan's input.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName } from "@mergeloop/core";
import { COMMENTS_IN_BODY, type CommentedThread, GitHubNotFound } from "@mergeloop/github";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import { REVIEW_MARKS } from "../src/Pass.ts";
import { openedMark, postMark } from "../src/Post.ts";
import { placedBy, postedAlready, readPost } from "../src/Posting.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const T0 = 1_000_000;
const PR = 7 as PrNumber;
const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const A = "a".repeat(40);
const B = "b".repeat(40);

/**
 * GitHub as the post reads it: the PR's head as GraphQL gives it, its pull ref's head (a fork's
 * real head), its threads, MergeLoop's reviews, its first file.
 */
const world = (o: {
  head: string;
  fork?: boolean;
  ref?: string | GitHubNotFound;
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
      mention: Effect.succeed("@mergeloop"),
      store,
      pull: (pr) =>
        read(`pull ${pr}`, {
          head: o.head,
          fork: o.fork ?? false,
          base: "main",
          trunk: "main",
          private: false,
          changedFiles: 1,
          author: Option.some("ada"),
        }),
      // Still told to merge: the sending tests read what one that is not comes to.
      told: () => Effect.succeed({ requested: true } as never),
      pullHead: (pr) =>
        Effect.flatMap(read(`pull head ${pr}`, o.ref ?? o.head), (ref) =>
          typeof ref === "string" ? Effect.succeed(ref) : Effect.fail(ref),
        ),
      threads: (pr) => read(`threads ${pr}`, o.threads ?? []),
      ourReviews: (pr) => read(`reviews ${pr}`, { ours: o.reviews ?? [], others: [] }),
      firstFile: (pr) => read(`first file ${pr}`, Option.some("src/a.rs")),
    });
    return { store, reads, read: read$ };
  });

/** A review of `head`, pending. */
const start = (head: string) =>
  Effect.flatMap(Store.ReviewStore, (s) =>
    s.startReview(PR, head, "main", Option.none(), Option.none(), T0),
  );

/** A review of `head`, ended approved: its first end, its post owed. */
const ended = (head: string) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const r = yield* start(head);
    const c = Option.getOrThrow(yield* store.claimReview(600_000, T0));
    expect(c.id).toBe(r.id);
    const done = {
      status: "approved",
      error: Option.none(),
      refused: false,
      ranOut: Option.none(),
      summary: "",
      findings: [],
      asked: [],
    } as const;
    expect(
      yield* store.concludeReview(
        r.id,
        { kind: "claim", claim: c.claim },
        { kind: "done", done, settles: [] },
        T0,
      ),
    ).toBe(true);
    const after = Option.getOrThrow(yield* store.review(r.id));
    expect(after.ends).toBe(1);
    return after;
  });

describe("the post of the PR's newest review", () => {
  it.effect("reads the threads, then the reviews, then the first file, into the plan's input", () =>
    Effect.gen(function* () {
      const r = yield* ended(A);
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
        // A thread its review opened, its review not read yet: behind.
        placed: Option.some({ kind: "behind" }),
        author: Option.some("ada"),
        requested: [],
        reviewed: [],
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("of another end, or with no mark, is not posted", () =>
    Effect.gen(function* () {
      const r = yield* ended(A);
      const other = yield* world({ head: A, reviews: [`said\n${postMark(r.id, 2)}`] });
      const read = yield* other.read({ review: r.id, end: 1 });
      expect(read.kind === "ready" && read.input.posted).toBe(false);
      // This end's mark on a review of MergeLoop's: posted.
      const own = yield* world({ head: A, reviews: [`said\n${postMark(r.id, 1)}`] });
      const posted = yield* own.read({ review: r.id, end: 1 });
      expect(posted.kind === "ready" && posted.input.posted).toBe(true);
    }).pipe(Effect.provide(stores)),
  );
});

describe("the post of a review no longer the PR's newest", () => {
  it.effect(
    "where a newer head was pushed before its review exists: superseded, read no further",
    () =>
      Effect.gen(function* () {
        const r = yield* ended(A);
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
        const older = yield* ended(A);
        const newer = yield* ended(B);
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

  it.effect("a review not in the store: missing, nothing read, one warning", () =>
    Effect.gen(function* () {
      const w = yield* world({ head: A });
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      expect(yield* w.read({ review: 99, end: 1 }).pipe(Effect.provide(logged))).toEqual({
        kind: "missing",
      });
      expect(w.reads).toEqual([]);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("a post owed has no review: nothing is sent");
      expect(logs[0]).toContain("review=99");
    }).pipe(Effect.provide(stores)),
  );
});

describe("a post no longer owed for its end", () => {
  it.effect(
    "after an author's retry came between (another count of ends): moved, nothing read",
    () =>
      Effect.gen(function* () {
        const r = yield* ended(A);
        const w = yield* world({ head: A });
        expect(yield* w.read({ review: r.id, end: 2 })).toEqual({ kind: "moved", review: r });
        expect(yield* w.read({ review: r.id, end: 0 })).toEqual({ kind: "moved", review: r });
        expect(w.reads).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("of a review not ended: moved, nothing read", () =>
    Effect.gen(function* () {
      const r = yield* start(A);
      const w = yield* world({ head: A });
      expect(yield* w.read({ review: r.id, end: 0 })).toEqual({ kind: "moved", review: r });
      expect(w.reads).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );
});

describe("a fork's PR", () => {
  it.effect("reads its head from its pull ref: GraphQL's lags it", () =>
    Effect.gen(function* () {
      const r = yield* ended(A);
      // GraphQL still says A; the pull ref has B, pushed before its review exists.
      const moved = yield* world({ head: A, fork: true, ref: B });
      expect((yield* moved.read({ review: r.id, end: 1 })).kind).toBe("superseded");
      expect(moved.reads).toEqual(["pull 7", "pull head 7"]);
      // GraphQL lags at an older head; the pull ref has this review's.
      const lagging = yield* world({ head: B, fork: true, ref: A });
      expect((yield* lagging.read({ review: r.id, end: 1 })).kind).toBe("ready");
      expect(lagging.reads).toEqual([
        "pull 7",
        "pull head 7",
        "threads 7",
        "reviews 7",
        "first file 7",
      ]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("its pull ref gone: the head GitHub gave for the PR; the PR gone: a failure", () =>
    Effect.gen(function* () {
      const r = yield* ended(A);
      const gone = yield* world({
        head: A,
        fork: true,
        ref: new GitHubNotFound({ what: "ref pull/7/head" }),
      });
      expect((yield* gone.read({ review: r.id, end: 1 })).kind).toBe("ready");
      expect(gone.reads).toEqual([
        "pull 7",
        "pull head 7",
        "threads 7",
        "reviews 7",
        "first file 7",
      ]);
      const moved = yield* world({
        head: B,
        fork: true,
        ref: new GitHubNotFound({ what: "ref pull/7/head" }),
      });
      expect((yield* moved.read({ review: r.id, end: 1 })).kind).toBe("superseded");
      const prGone = yield* world({
        head: A,
        fork: true,
        ref: new GitHubNotFound({ what: "pull 7", pr: 7 }),
      });
      const failed = yield* Effect.flip(prGone.read({ review: r.id, end: 1 }));
      expect(failed instanceof GitHubNotFound && failed.pr).toBe(7);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("not a fork: the pull ref is not read", () =>
    Effect.gen(function* () {
      const r = yield* ended(A);
      const w = yield* world({ head: B, ref: A });
      expect((yield* w.read({ review: r.id, end: 1 })).kind).toBe("superseded");
      expect(w.reads).toEqual(["pull 7"]);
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

describe("where a posted review's comments went", () => {
  const mark = postMark(12, 2);
  const END = `\n\n${REVIEW_MARKS[0]}\n${mark}`;
  const listing = (places: ReadonlyArray<number>) =>
    `\n\n${openedMark(places)}\n${REVIEW_MARKS[0]}\n${mark}`;
  const lines = (places: ReadonlyArray<number>) =>
    Option.some({ kind: "lines", opened: Option.some(places) });
  const opened: CommentedThread = {
    id: "T",
    resolved: false,
    commentId: 1,
    comments: [{ body: `a finding\n${mark}`, ours: true }],
  };

  it("on their lines: what its body lists it opened, by place", () => {
    expect(openedMark([0, 2])).toBe("<!-- mergeloop-opened 0,2 -->");
    expect(openedMark([])).toBe("<!-- mergeloop-opened -->");
    expect(placedBy(mark, [], [`said${listing([0, 2])}\n`])).toEqual(lines([0, 2]));
    expect(placedBy(mark, [], [`said${listing([])}`])).toEqual(lines([]));
    // Seen by a thread too: its body read all the same.
    expect(placedBy(mark, [opened], [`said${listing([1])}`])).toEqual(lines([1]));
  });

  it("posted before its body listed what it opened: on their lines, none listed", () => {
    expect(placedBy(mark, [], [`said${END}`])).toEqual(
      Option.some({ kind: "lines", opened: Option.none() }),
    );
    // A line of text with a list in it is not the list: MergeLoop's starts its own line.
    expect(placedBy(mark, [], [`said ${openedMark([1])}${END}`])).toEqual(
      Option.some({ kind: "lines", opened: Option.none() }),
    );
  });

  it("seen by a thread of its own, its review not read yet: behind", () => {
    expect(placedBy(mark, [opened], [])).toEqual(Option.some({ kind: "behind" }));
  });

  it("in its body: the mark saying so just before its own", () => {
    expect(
      placedBy(
        mark,
        [],
        [
          `said\n\n**\`a.rs:1\`**\nx\n\n${openedMark([0])}\n${REVIEW_MARKS[0]}\n${COMMENTS_IN_BODY}\n${mark}`,
        ],
      ),
    ).toEqual(Option.some({ kind: "body" }));
  });

  it("a list that does not read: cannot be told", () => {
    for (const bad of [
      "<!-- mergeloop-opened 0,,2 -->",
      "<!-- mergeloop-opened a -->",
      "<!-- mergeloop-opened 1 2 -->",
      "<!-- mergeloop-opened  -->",
      "<!-- mergeloop-opened -1 -->",
      "<!-- mergeloop-opened 1234567 -->",
    ])
      expect(placedBy(mark, [], [`said\n\n${bad}\n${REVIEW_MARKS[0]}\n${mark}`]), bad).toEqual(
        Option.some({ kind: "unknown" }),
      );
  });

  it("text a run wrote cannot make one read as another: the lines that end it are MergeLoop's", () => {
    // A summary ending in the mark of a body that holds its comments, before MergeLoop's own.
    expect(placedBy(mark, [], [`said ${COMMENTS_IN_BODY}${listing([0])}`])).toEqual(lines([0]));
    // A summary ending in a list of its own, before MergeLoop's.
    expect(placedBy(mark, [], [`said\n${openedMark([5])}${listing([0])}`])).toEqual(lines([0]));
    // Text quoting the review's mark and the post's, before MergeLoop's own.
    expect(placedBy(mark, [], [`x ${REVIEW_MARKS[0]}\n${mark} y${listing([])}`])).toEqual(
      lines([]),
    );
  });

  it("not posted: none; ending in its mark otherwise: unknown", () => {
    expect(placedBy(mark, [], [])).toEqual(Option.none());
    expect(placedBy(mark, [], [`said\n${postMark(12, 1)}`])).toEqual(Option.none());
    expect(placedBy(mark, [], [`edited\n${mark}`])).toEqual(Option.some({ kind: "unknown" }));
    // The review's mark earlier in it is not the line before its own.
    expect(placedBy(mark, [], [`x ${REVIEW_MARKS[0]} y\nedited\n${mark}`])).toEqual(
      Option.some({ kind: "unknown" }),
    );
  });
});
