// The post's door (`postsDue`, `postDone`, `postDoneSaying`): a post owed listed with the end it
// is owed for (the review's count of ends), and settled only for that end, once, whatever moves
// the review's claim meanwhile. Each test ends with what `seen` reads: the review's row (status,
// claim, ends, post owed), the posts listed, and the PR's activity.

import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, Review } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Statement from "effect/sql/Statement";
import { Heard, REPLIES_HOLD_MOST_MS, REPLIES_PACE_KEY } from "../src/Heard.ts";
import { RepoStore } from "../src/RepoStore.ts";
import {
  MAX_POST_ROUNDS,
  type ReviewAnswers,
  type ReviewDone,
  ReviewStore,
} from "../src/ReviewStore.ts";
import {
  concludeSaying,
  finishReviewSaying,
  postDoneSaying,
  reowePostSaying,
} from "../src/reviewEnd.ts";
import { StoreError } from "../src/StoreError.ts";
import { exec, Stores, T0 } from "./support.ts";

const LEASE = 600_000;
const PR = 7 as PrNumber;
const HEAD = "a".repeat(40);

const judged = (id: string, o: Record<string, unknown>) =>
  Schema.decodeUnknownSync(Review.Judged)({
    id,
    kind: "other",
    title: `finding ${id}`,
    file: "a.rs",
    line: 3,
    confidence: 90,
    lean: "change",
    finding: "f",
    unsure: "u",
    checked: ["c"],
    would_clear: "w",
    suggestion: "s",
    evidence: { command: "cargo test", failed: true },
    asked: false,
    sent_back: false,
    bar: 50,
    ...o,
  });

const ending = (status: ReviewDone["status"], o: Partial<ReviewDone> = {}): ReviewDone => ({
  status,
  error: status === "failed" ? Option.some("it failed") : Option.none(),
  refused: false,
  ranOut: Option.none(),
  summary: "",
  findings:
    status === "asks"
      ? [judged("f1", { asked: true })]
      : status === "changes"
        ? [judged("f1", { sent_back: true })]
        : [],
  asked: status === "asks" ? ["mona"] : [],
  ...o,
});

/** A review of `head` on `pr`, claimed and concluded `done` under its claim: its post owed. */
const owed = (pr: PrNumber = PR, head = HEAD, done: ReviewDone = ending("failed")) =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    yield* store.startReview(pr, head, "main", Option.none(), Option.none(), T0);
    const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
    expect(
      yield* store.concludeReview(
        c.id,
        { kind: "claim", claim: c.claim },
        { kind: "done", done, settles: [] },
        T0 + 1,
      ),
    ).toBe(true);
    return c.id;
  });

/** The review's row, the posts listed, and its PR's activity. */
const seen = (id: number, pr: PrNumber = PR) =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    const repo = yield* RepoStore;
    const [row] = yield* exec("SELECT status, claim, ends, post_due FROM reviews WHERE id = ?", id);
    const events = yield* repo.events(Option.some(pr), 10);
    return {
      row,
      posts: yield* store.postsDue,
      activity: events.map((e) => `${e.kind}: ${e.message}`).reverse(),
    };
  });

describe("a post owed", () => {
  it.effect("is listed by review, with the end it is owed for", () =>
    Effect.gen(function* () {
      // Concluded later, the lower review is listed first all the same.
      const a = yield* owed(8 as PrNumber, "b".repeat(40));
      const b = yield* owed(9 as PrNumber, "c".repeat(40));
      expect(yield* seen(a, 8 as PrNumber)).toEqual({
        row: { status: "failed", claim: 2, ends: 1, post_due: 1 },
        posts: [
          { review: a, end: 1 },
          { review: b, end: 1 },
        ],
        activity: [],
      });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("is settled once, for the end it was owed for alone", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* owed();
      // Another end's settles nothing.
      expect(yield* store.postDone(r, 2, T0 + 2)).toBe(false);
      expect(yield* seen(r)).toEqual({
        row: { status: "failed", claim: 2, ends: 1, post_due: 1 },
        posts: [{ review: r, end: 1 }],
        activity: [],
      });
      expect(yield* store.postDone(r, 1, T0 + 2)).toBe(true);
      // Settled again, as a replay after its confirmation: nothing more.
      expect(yield* store.postDone(r, 1, T0 + 3)).toBe(false);
      expect(yield* seen(r)).toEqual({
        row: { status: "failed", claim: 2, ends: 1, post_due: 0 },
        posts: [],
        activity: [],
      });
      expect(yield* exec("SELECT updated_at FROM reviews WHERE id = ?", r)).toEqual([
        { updated_at: T0 + 2 },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("is settled for its own review alone, another's of the same end kept", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const a = yield* owed(8 as PrNumber, "b".repeat(40));
      const b = yield* owed(9 as PrNumber, "c".repeat(40));
      expect(yield* store.postDone(a, 1, T0 + 2)).toBe(true);
      expect(yield* seen(b, 9 as PrNumber)).toEqual({
        row: { status: "failed", claim: 2, ends: 1, post_due: 1 },
        posts: [{ review: b, end: 1 }],
        activity: [],
      });
    }).pipe(Effect.provide(Stores)),
  );

  for (const status of ["asks", "changes"] as const)
    it.effect(
      `of an end that ${status}, is settled under that end though a question moved the claim`,
      () =>
        Effect.gen(function* () {
          const store = yield* ReviewStore;
          const r = yield* owed(PR, HEAD, ending(status));
          const listed = yield* store.postsDue;
          expect(listed).toEqual([{ review: r, end: 1 }]);
          // A person's question claimed, then a restart's release: the claim moves twice.
          yield* store.addQuestion(r, "f1", "why?", "mona", T0 + 2);
          const taken = Option.getOrThrow(yield* store.claimQuestion(LEASE, T0 + 3));
          expect(taken[0].id).toBe(r);
          expect(yield* store.releaseReviews(T0 + 4)).toBe(1);
          expect(yield* seen(r)).toEqual({
            row: { status, claim: 4, ends: 1, post_due: 1 },
            posts: [{ review: r, end: 1 }],
            activity: [],
          });
          // The post settled under the end it was listed with: once, and listed no more.
          expect(yield* store.postDone(r, listed[0]?.end ?? 0, T0 + 5)).toBe(true);
          expect(yield* store.postDone(r, 1, T0 + 6)).toBe(false);
          expect(yield* seen(r)).toEqual({
            row: { status, claim: 4, ends: 1, post_due: 0 },
            posts: [],
            activity: [],
          });
        }).pipe(Effect.provide(Stores)),
    );

  it.effect("of an earlier end, settled late, never settles a later end's", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* owed();
      // Its author retries it before its post went out; it ends again.
      expect(yield* store.retryAuthorReview(r, HEAD, "main", 5, T0 + 2)).toBe(true);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 2));
      expect(
        yield* store.concludeReview(
          r,
          { kind: "claim", claim: c.claim },
          { kind: "done", done: ending("failed"), settles: [] },
          T0 + 3,
        ),
      ).toBe(true);
      // The first end's post, finishing late, settles nothing.
      expect(yield* store.postDone(r, 1, T0 + 4)).toBe(false);
      expect(yield* seen(r)).toEqual({
        row: { status: "failed", claim: 4, ends: 2, post_due: 1 },
        posts: [{ review: r, end: 2 }],
        activity: [],
      });
      expect(yield* store.postDone(r, 2, T0 + 5)).toBe(true);
      expect((yield* seen(r)).posts).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "is settled under its end after a human's answer, a finding withdrawn, or a resolve",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        // A human answers an end that asks.
        const a = yield* owed(11 as PrNumber, "b".repeat(40), ending("asks"));
        const answer: ReviewAnswers = {
          answers: new Map(),
          by: "mona",
          note: "",
          status: "approved",
        };
        expect(yield* store.answerReview(a, answer, T0 + 2)).toBe(true);
        // The agent withdraws a finding it sent back.
        const b = yield* owed(12 as PrNumber, "c".repeat(40), ending("changes"));
        expect(Option.isSome(yield* store.withdrawFinding(b, "f1", "wrong", T0 + 2))).toBe(true);
        // The author resolves every thread of an end that sent back.
        const c = yield* owed(13 as PrNumber, "d".repeat(40), ending("changes"));
        expect(yield* store.approveResolved(c, T0 + 2)).toBe(true);
        for (const [id, pr] of [
          [a, 11],
          [b, 12],
          [c, 13],
        ] as const) {
          expect(yield* seen(id, pr as PrNumber)).toMatchObject({
            row: { status: "approved", ends: 1, post_due: 1 },
            activity: [],
          });
          expect(yield* store.postDone(id, 1, T0 + 3)).toBe(true);
        }
        expect(yield* store.postsDue).toEqual([]);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "given up says why on the PR's activity in the same commit, only where it was owed",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const repo = yield* RepoStore;
        const r = yield* owed();
        const said = {
          pr: PR,
          kind: "review-post-dropped",
          message: "the PR is gone",
          key: `review-post:${r}:end:1`,
        };
        expect(yield* postDoneSaying(store, repo)(r, 1, T0 + 2, said)).toBe(true);
        expect(yield* postDoneSaying(store, repo)(r, 1, T0 + 3, said)).toBe(false);
        expect(yield* seen(r)).toEqual({
          row: { status: "failed", claim: 2, ends: 1, post_due: 0 },
          posts: [],
          activity: ["review-post-dropped: the PR is gone"],
        });
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("given up, its line's write failing, stays owed and nothing changes", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      const r = yield* owed();
      const failing = {
        ...repo,
        record: () => Effect.fail(new StoreError({ message: "the activity is full" })),
      };
      const said = {
        pr: PR,
        kind: "review-post-dropped",
        message: "the PR is gone",
        key: `review-post:${r}:end:1`,
      };
      const exit = yield* Effect.exit(postDoneSaying(store, failing)(r, 1, T0 + 2, said));
      expect(exit._tag).toBe("Failure");
      expect(yield* seen(r)).toEqual({
        row: { status: "failed", claim: 2, ends: 1, post_due: 1 },
        posts: [{ review: r, end: 1 }],
        activity: [],
      });
      expect(yield* exec("SELECT updated_at FROM reviews WHERE id = ?", r)).toEqual([
        { updated_at: T0 + 1 },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("settled with nothing to say, says nothing", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      const r = yield* owed();
      expect(yield* postDoneSaying(store, repo)(r, 1, T0 + 2, undefined)).toBe(true);
      expect(yield* seen(r)).toEqual({
        row: { status: "failed", claim: 2, ends: 1, post_due: 0 },
        posts: [],
        activity: [],
      });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("is owed by no review that is not ended: SQLite refuses one on a stale review", () =>
    Effect.gen(function* () {
      const r = yield* owed();
      const exit = yield* Effect.exit(exec("UPDATE reviews SET status = 'stale' WHERE id = ?", r));
      expect(exit._tag).toBe("Failure");
      expect(yield* seen(r)).toEqual({
        row: { status: "failed", claim: 2, ends: 1, post_due: 1 },
        posts: [{ review: r, end: 1 }],
        activity: [],
      });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuses a review id, a time or an end that is none", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* owed();
      for (const call of [
        store.postDone(-1, 1, T0),
        store.postDone(r, 1, -1),
        store.postDone(r, 0, T0),
        store.postDone(r, -1, T0),
        store.postDone(r, 1.5, T0),
      ])
        expect((yield* Effect.exit(call))._tag).toBe("Failure");
      expect(yield* seen(r)).toEqual({
        row: { status: "failed", claim: 2, ends: 1, post_due: 1 },
        posts: [{ review: r, end: 1 }],
        activity: [],
      });
    }).pipe(Effect.provide(Stores)),
  );
});

describe("a review's count of ends", () => {
  it.effect("moves on with each end, its worker's failed end too, and with no stale drop", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      // Its worker's failed end: an end, owing no post.
      yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      expect(
        yield* finishReviewSaying(store, repo)(c.id, c.claim, ending("failed"), T0 + 1, undefined),
      ).toBe(true);
      expect((yield* seen(c.id)).row).toEqual({ status: "failed", claim: 2, ends: 1, post_due: 0 });
      // Dropped as stale, by its worker or by a conclusion: no end.
      yield* store.startReview(
        8 as PrNumber,
        "b".repeat(40),
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      const s = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      expect(yield* store.staleReview(s.id, s.claim, T0 + 1)).toBe(true);
      yield* store.startReview(
        9 as PrNumber,
        "c".repeat(40),
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      const t = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      expect(
        yield* concludeSaying(store, repo)(
          t.id,
          { kind: "claim", claim: t.claim },
          { kind: "stale" },
          T0 + 1,
          undefined,
        ),
      ).toBe(true);
      for (const [id, pr] of [
        [s.id, 8],
        [t.id, 9],
      ] as const)
        expect(yield* seen(id, pr as PrNumber)).toMatchObject({
          row: { status: "stale", ends: 0, post_due: 0 },
          activity: [],
        });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("names each line by its end: an end, its post given up, a retry, a later end", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      // Keys as the wiring builds them: the review, the end's count, and the line's own prefix.
      const endKey = (id: number, ends: number) => `review:${id}:end:${ends}`;
      const postKey = (id: number, end: number) => `review-post:${id}:end:${end}`;
      // Attempt 1 sent; the review ends failed by its worker, its first end.
      yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      const one = { review: c.id, kind: "review", attempt: c.claim } as const;
      yield* store.attemptAwaited(one, T0);
      const before = Option.getOrThrow(yield* store.review(c.id));
      expect(
        yield* concludeSaying(store, repo)(
          c.id,
          { kind: "claim", claim: c.claim },
          { kind: "done", done: ending("failed"), settles: [] },
          T0 + 1,
          {
            pr: PR,
            kind: "review-failed",
            message: "it failed",
            key: endKey(c.id, before.ends + 1),
          },
        ),
      ).toBe(true);
      // Its post given up for good.
      const [due] = yield* store.postsDue;
      expect(
        yield* postDoneSaying(store, repo)(c.id, due?.end ?? 0, T0 + 2, {
          pr: PR,
          kind: "review-post-dropped",
          message: "the PR could not be told",
          key: postKey(c.id, due?.end ?? 0),
        }),
      ).toBe(true);
      // Its author retries it; attempt 1's run, still awaited, delivers and ends it again.
      expect(yield* store.retryAuthorReview(c.id, HEAD, "main", 5, T0 + 3)).toBe(true);
      expect(yield* store.attemptDelivered(one, HEAD, "{}", { kind: "conclude" }, T0 + 4)).toBe(
        "due",
      );
      const later = Option.getOrThrow(yield* store.review(c.id));
      expect(
        yield* concludeSaying(store, repo)(
          c.id,
          { kind: "due", attempt: 1 },
          { kind: "done", done: ending("approved"), settles: [] },
          T0 + 5,
          {
            pr: PR,
            kind: "review-approved",
            message: "cleared 0 things alone",
            key: endKey(c.id, later.ends + 1),
          },
        ),
      ).toBe(true);
      expect(yield* seen(c.id)).toEqual({
        row: { status: "approved", claim: 3, ends: 2, post_due: 1 },
        posts: [{ review: c.id, end: 2 }],
        activity: [
          "review-failed: it failed",
          "review-post-dropped: the PR could not be told",
          "review-approved: cleared 0 things alone",
        ],
      });
    }).pipe(Effect.provide(Stores)),
  );
});

describe("the review's other doors, kept to what they do", () => {
  it.effect(
    "a human's answer makes the review approved or changes, a status that is none refused first",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const r = yield* owed();
        const answer = (status: string) =>
          ({ answers: new Map(), by: "mona", note: "", status }) as unknown as ReviewAnswers;
        // Refused the same on a review that waits on a human and on one that does not.
        const open = yield* store.startReview(
          8 as PrNumber,
          "b".repeat(40),
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        for (const status of ["pending", "running", "stale", "asks", "failed"])
          for (const id of [r, open.id])
            expect(
              (yield* Effect.exit(store.answerReview(id, answer(status), T0 + 2)))._tag,
              status,
            ).toBe("Failure");
        expect(yield* seen(r)).toEqual({
          row: { status: "failed", claim: 2, ends: 1, post_due: 1 },
          posts: [{ review: r, end: 1 }],
          activity: [],
        });
        expect(yield* store.answerReview(r, answer("changes"), T0 + 3)).toBe(true);
        expect(yield* seen(r)).toEqual({
          row: { status: "changes", claim: 2, ends: 1, post_due: 1 },
          posts: [{ review: r, end: 1 }],
          activity: [],
        });
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("a stale drops only a review its worker runs: never one pending", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
      expect(yield* store.staleReview(r.id, r.claim, T0 + 1)).toBe(false);
      expect(yield* seen(r.id)).toEqual({
        row: { status: "pending", claim: 0, ends: 0, post_due: 0 },
        posts: [],
        activity: [],
      });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("an end due is read of an open review only", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      const at = { review: c.id, kind: "review", attempt: c.claim } as const;
      yield* store.attemptAwaited(at, T0);
      yield* store.attemptDelivered(at, HEAD, "{}", { kind: "conclude" }, T0 + 1);
      expect(Option.isSome(yield* store.deliveryDue(c.id))).toBe(true);
      // A row that says its end is due on a review that ended: none read.
      yield* exec("UPDATE reviews SET status = 'approved' WHERE id = ?", c.id);
      expect(yield* store.deliveryDue(c.id)).toEqual(Option.none());
      expect(yield* seen(c.id)).toEqual({
        row: { status: "approved", claim: 1, ends: 0, post_due: 0 },
        posts: [],
        activity: [],
      });
    }).pipe(Effect.provide(Stores)),
  );
});

describe("a post's last try", () => {
  it.effect("is kept for the end it is owed for, while it is owed, and listed with it", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* owed();
      expect(yield* store.postTried(id, 1, T0 + 5)).toBe(true);
      expect(yield* store.postsDue).toEqual([{ review: id, end: 1, triedAt: T0 + 5 }]);
      expect(yield* store.postTried(id, 1, T0 + 9)).toBe(true);
      expect(yield* store.postsDue).toEqual([{ review: id, end: 1, triedAt: T0 + 9 }]);
      // Another end's, or once settled: nothing written.
      expect(yield* store.postTried(id, 2, T0 + 10)).toBe(false);
      expect(yield* store.postDone(id, 1, T0 + 11)).toBe(true);
      expect(yield* store.postTried(id, 1, T0 + 12)).toBe(false);
      expect(yield* exec("SELECT post_tried_at FROM reviews WHERE id = ?", id)).toEqual([
        { post_tried_at: null },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "its begun mark kept for the end it is owed for, while owed; a later end owed unbegun",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const id = yield* owed();
        expect(yield* store.postsDue).toEqual([{ review: id, end: 1 }]);
        // Another end's: nothing marked.
        expect(yield* store.postBegun(id, 2)).toBe(false);
        expect(yield* store.postBegun(id, 1)).toBe(true);
        expect(yield* store.postsDue).toEqual([{ review: id, end: 1, begun: true }]);
        // Retried by its author and ended again: its later end's post owed, never begun.
        expect(yield* store.retryAuthorReview(id, HEAD, "main", 5, T0 + 6)).toBe(true);
        const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 7));
        expect(
          yield* store.concludeReview(
            c.id,
            { kind: "claim", claim: c.claim },
            { kind: "done", done: ending("failed"), settles: [] },
            T0 + 8,
          ),
        ).toBe(true);
        expect(yield* store.postsDue).toEqual([{ review: id, end: 2 }]);
        expect(yield* store.postBegun(id, 2)).toBe(true);
        expect(yield* store.postsDue).toEqual([{ review: id, end: 2, begun: true }]);
        expect(yield* store.postDone(id, 2, T0 + 9)).toBe(true);
        expect(yield* store.postBegun(id, 2)).toBe(false);
        expect(
          Exit.isFailure(
            yield* Effect.exit(exec("UPDATE reviews SET post_begun = 0 WHERE id = ?", id)),
          ),
        ).toBe(true);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "its begun mark kept for its own review alone, another's of the same end unmarked",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const a = yield* owed();
        const b = yield* owed(8 as PrNumber);
        expect(yield* store.postBegun(a, 1)).toBe(true);
        expect(yield* store.postsDue).toEqual([
          { review: a, end: 1, begun: true },
          { review: b, end: 1 },
        ]);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("goes with an author's retry", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* owed();
      expect(yield* store.postTried(id, 1, T0 + 5)).toBe(true);
      expect(yield* store.retryAuthorReview(id, HEAD, "main", 5, T0 + 6)).toBe(true);
      expect(yield* exec("SELECT post_due, post_tried_at FROM reviews WHERE id = ?", id)).toEqual([
        { post_due: 0, post_tried_at: null },
      ]);
      expect(yield* store.postsDue).toEqual([]);
      expect(
        Exit.isFailure(
          yield* Effect.exit(exec("UPDATE reviews SET post_tried_at = -1 WHERE id = ?", id)),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuses a review id, a time or an end that is none", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* owed();
      for (const call of [store.postBegun(-1, 1), store.postBegun(id, 0), store.postBegun(id, -1)])
        expect(yield* Effect.flip(call)).toBeInstanceOf(StoreError);
      expect(yield* store.postsDue).toEqual([{ review: id, end: 1 }]);
      for (const call of [
        store.postTried(-1, 1, T0),
        store.postTried(1, 0, T0),
        store.postTried(1, 1, -1),
      ])
        expect(yield* Effect.flip(call)).toBeInstanceOf(StoreError);
    }).pipe(Effect.provide(Stores)),
  );
});

describe("when the repo's reviews fall due", () => {
  it.effect(
    "is the earliest of a pending review's retry, a running one's lease, an end due; none with none",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        expect(yield* store.dueAt(LEASE)).toEqual(Option.none());
        // Ended, owing a post: nothing for a pass to take.
        yield* owed();
        expect(yield* store.dueAt(LEASE)).toEqual(Option.none());
        // Running: its claim's lease.
        yield* store.startReview(
          8 as PrNumber,
          "b".repeat(40),
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 5));
        expect(yield* store.dueAt(LEASE)).toEqual(Option.some(T0 + 5 + LEASE));
        // Waiting a minute: its retry, sooner than the lease.
        expect(yield* store.waitReview(c.id, c.claim, 60_000, T0 + 6)).toBe(true);
        expect(yield* store.dueAt(LEASE)).toEqual(Option.some(T0 + 6 + 60_000));
        // Pending with no retry: due now.
        yield* store.startReview(
          9 as PrNumber,
          "c".repeat(40),
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        expect(yield* store.dueAt(LEASE)).toEqual(Option.some(0));
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "the review work due: the reviews' and the ends', and a post owed at its next try, in one read",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const RETRY = 60_000;
        expect(yield* store.workDueAt(LEASE, RETRY, T0)).toEqual(Option.none());
        // A post owed, never tried: due now, where the reviews alone have nothing.
        const id = yield* owed();
        expect(yield* store.dueAt(LEASE)).toEqual(Option.none());
        expect(yield* store.workDueAt(LEASE, RETRY, T0)).toEqual(Option.some(0));
        // Tried and left owed: a retry on at the soonest.
        expect(yield* store.postTried(id, 1, T0 + 5)).toBe(true);
        expect(yield* store.workDueAt(LEASE, RETRY, T0)).toEqual(Option.some(T0 + 5 + RETRY));
        // A running review whose lease runs out first: that.
        yield* store.startReview(
          8 as PrNumber,
          "b".repeat(40),
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        yield* store.claimReview(LEASE, T0 - LEASE + 10);
        expect(yield* store.workDueAt(LEASE, RETRY, T0)).toEqual(Option.some(T0 + 10));
        // Each part found by its own index: the posts owed by their partial one.
        const plan = (yield* exec(
          `EXPLAIN QUERY PLAN SELECT coalesce(post_tried_at + 60000, 0) FROM reviews WHERE post_due = 1`,
        )) as ReadonlyArray<{ detail: string }>;
        expect(plan.map((p) => p.detail).join("\n")).toContain("reviews_post_due");
        for (const call of [store.workDueAt(-1, RETRY, T0), store.workDueAt(LEASE, -1, T0)])
          expect(yield* Effect.flip(call)).toBeInstanceOf(StoreError);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("a person's reply kept and not yet taken is review work due now, of any PR", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const heard = yield* Heard;
      const RETRY = 60_000;
      yield* store.startReview(
        8 as PrNumber,
        "b".repeat(40),
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      yield* store.claimReview(LEASE, T0);
      expect(yield* store.workDueAt(LEASE, RETRY, T0)).toEqual(Option.some(T0 + LEASE));
      yield* exec("UPDATE reviews SET status = 'asks' WHERE number = 8");
      yield* heard.keep("d", [{ kind: "thread", pr: 8 as PrNumber, by: "ann" }], T0);
      expect(yield* store.workDueAt(LEASE, RETRY, T0)).toEqual(Option.some(0));
      // A reply of each kind counts, alone.
      for (const reply of [
        { kind: "approved", pr: 8 as PrNumber, by: "bo", commit: "c" },
        { kind: "changes_requested", pr: 8 as PrNumber, by: "bo", commit: "c", note: "n" },
        { kind: "said", pr: 8 as PrNumber, by: "bo" },
      ] as const) {
        yield* heard.clear(yield* heard.replies(8 as PrNumber));
        expect(yield* store.workDueAt(LEASE, RETRY, T0), reply.kind).toEqual(Option.none());
        yield* heard.keep(`d-${reply.kind}`, [reply], T0);
        expect(yield* store.workDueAt(LEASE, RETRY, T0), reply.kind).toEqual(Option.some(0));
      }
      // The queue's facts are not the review's work; once taken, the reply is none either.
      yield* heard.clear(yield* heard.replies(8 as PrNumber));
      yield* heard.keep("e", [{ kind: "pushed", pr: 8 as PrNumber, head: "c" }], T0);
      expect(yield* store.workDueAt(LEASE, RETRY, T0)).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "a reply held by the replies' pace is due when the pace lets its PR be read, no further than the most",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const heard = yield* Heard;
        const RETRY = 60_000;
        for (const pr of [8, 9]) {
          yield* store.startReview(
            pr as PrNumber,
            "b".repeat(40),
            "main",
            Option.none(),
            Option.none(),
            T0,
          );
          yield* exec(`UPDATE reviews SET status = 'asks' WHERE number = ${pr}`);
        }
        yield* heard.keep("d", [{ kind: "thread", pr: 8 as PrNumber, by: "ann" }], T0);
        const due = store.workDueAt(LEASE, RETRY, T0);
        // The step held: the hold's end.
        yield* heard.setPace({ start: T0, spent: 171, hold: T0 + 30_000, backoff: [] });
        expect(yield* due).toEqual(Option.some(T0 + 30_000));
        // Its PR backing off past the hold: its back-off's end.
        yield* heard.setPace({
          start: T0,
          spent: 171,
          hold: T0 + 30_000,
          backoff: [{ pr: 8 as PrNumber, n: 1, until: T0 + 120_000 }],
        });
        expect(yield* due).toEqual(Option.some(T0 + 120_000));
        // Another PR's reply, not backing off: the hold's end, the sooner.
        yield* heard.keep("e", [{ kind: "thread", pr: 9 as PrNumber, by: "ann" }], T0);
        expect(yield* due).toEqual(Option.some(T0 + 30_000));
        // Ended: due at that time, past.
        yield* heard.setPace({ start: T0, spent: 0, hold: T0 - 5, backoff: [] });
        expect(yield* due).toEqual(Option.some(T0 - 5));
        // A time past the most, as a clock stepped back leaves: the most.
        yield* heard.setPace({
          start: T0,
          spent: 0,
          hold: T0 + 9 * REPLIES_HOLD_MOST_MS,
          backoff: [],
        });
        expect(yield* due).toEqual(Option.some(T0 + REPLIES_HOLD_MOST_MS));
        // A back-off past the most, the step not held: the most too.
        const far = T0 + 9 * REPLIES_HOLD_MOST_MS;
        yield* heard.setPace({
          start: T0,
          spent: 0,
          hold: 0,
          backoff: [
            { pr: 8 as PrNumber, n: 1, until: far },
            { pr: 9 as PrNumber, n: 1, until: far },
          ],
        });
        expect(yield* due).toEqual(Option.some(T0 + REPLIES_HOLD_MOST_MS));
        // A time that is none: refused.
        expect(yield* Effect.flip(store.workDueAt(LEASE, RETRY, -1))).toBeInstanceOf(StoreError);
        // A pace that is not one: due now.
        yield* exec(`UPDATE meta SET value = '{' WHERE key = '${REPLIES_PACE_KEY}'`);
        expect(yield* due).toEqual(Option.some(0));
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("a reply held, and other review work due sooner: the sooner", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const heard = yield* Heard;
      yield* store.startReview(
        8 as PrNumber,
        "b".repeat(40),
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      yield* exec("UPDATE reviews SET status = 'asks' WHERE number = 8");
      yield* heard.keep("d", [{ kind: "thread", pr: 8 as PrNumber, by: "ann" }], T0);
      yield* heard.setPace({ start: T0, spent: 171, hold: T0 + 30_000, backoff: [] });
      expect(yield* store.workDueAt(LEASE, 60_000, T0)).toEqual(Option.some(T0 + 30_000));
      // A review pending, never tried: due now, before the hold.
      yield* store.startReview(
        10 as PrNumber,
        "c".repeat(40),
        "main",
        Option.none(),
        Option.none(),
        T0,
      );
      expect(yield* store.workDueAt(LEASE, 60_000, T0)).toEqual(Option.some(0));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "the pace row read one way by the step and by the due time, whatever it holds: never a throw",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const heard = yield* Heard;
        const repo = yield* RepoStore;
        yield* store.startReview(
          8 as PrNumber,
          "b".repeat(40),
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        yield* exec("UPDATE reviews SET status = 'asks' WHERE number = 8");
        yield* heard.keep("d", [{ kind: "thread", pr: 8 as PrNumber, by: "ann" }], T0);
        const shapes = [
          "{",
          "",
          "null",
          "[]",
          "123",
          '"hello"',
          "true",
          "{}",
          '{"start":0,"spent":0,"hold":"abc","backoff":[]}',
          '{"start":0,"spent":0,"hold":[],"backoff":[]}',
          '{"start":0,"spent":0,"hold":{},"backoff":[]}',
          '{"start":0,"spent":0,"hold":null,"backoff":[]}',
          '{"start":0,"spent":0,"hold":true,"backoff":[]}',
          `{"start":0,"spent":0,"hold":${T0 + 1000.5},"backoff":[]}`,
          `{"start":-1,"spent":0,"hold":${T0 + 50000},"backoff":[]}`,
          '{"start":0,"spent":-5,"hold":0,"backoff":[]}',
          '{"start":0,"spent":0,"hold":-5,"backoff":[]}',
          '{"start":0,"spent":0,"hold":0,"backoff":"bad"}',
          '{"start":0,"spent":0,"hold":0,"backoff":123}',
          '{"start":0,"spent":0,"hold":0,"backoff":null}',
          '{"start":0,"spent":0,"hold":0,"backoff":["{"]}',
          '{"start":0,"spent":0,"hold":0,"backoff":["abc"]}',
          '{"start":0,"spent":0,"hold":0,"backoff":[123]}',
          `{"start":0,"spent":0,"hold":0,"backoff":{"a":{"pr":8,"n":1,"until":${T0 + 99999}}}}`,
          '{"start":0,"spent":0,"hold":0,"backoff":[{"pr":8,"n":1,"until":"bad"}]}',
          `{"start":0,"spent":0,"hold":0,"backoff":[{"pr":0,"n":1,"until":${T0 + 5000}}]}`,
          `{"start":0,"spent":0,"hold":0,"backoff":[{"pr":8,"n":-1,"until":${T0 + 5000}}]}`,
          `{"start":0,"spent":0,"hold":0,"backoff":[{"pr":8,"n":1.5,"until":${T0 + 5000}}]}`,
          `{"start":0,"spent":0,"hold":0,"backoff":[{"pr":8,"n":1000000000000,"until":${T0 + 5000}}]}`,
          JSON.stringify({
            start: T0,
            spent: 0,
            hold: 0,
            backoff: Array.from({ length: 101 }, (_, i) => ({ pr: i + 1, n: 1, until: T0 + 5000 })),
          }),
          JSON.stringify({
            start: T0,
            spent: 0,
            hold: 0,
            backoff: [
              { pr: 8, n: 1, until: T0 - 10 },
              { pr: 8, n: 2, until: T0 + 500_000 },
            ],
          }),
          JSON.stringify({
            start: 1e15,
            spent: 0,
            hold: 1e15,
            backoff: [{ pr: 8, n: 1, until: 1e15 }],
          }),
          JSON.stringify({ start: T0, spent: 0, hold: T0 + 5000, backoff: [], extra: "ignored" }),
        ];
        // One read, the pace's with it: no statement more for a reply kept.
        const reads: Array<unknown> = [];
        yield* store.workDueAt(LEASE, 60_000, T0).pipe(
          Effect.provideService(Statement.CurrentTransformer, (self) =>
            Effect.sync(() => {
              reads.push(self.compile());
              return self;
            }),
          ),
        );
        expect(reads).toHaveLength(1);
        for (const text of shapes) {
          yield* repo.setMeta(REPLIES_PACE_KEY, text);
          const pace = yield* heard.pace;
          const due = yield* store.workDueAt(LEASE, 60_000, T0);
          // No pace: due now. A pace: PR 8's later of the hold and its back-off, at most the most.
          const of8 = pace?.backoff.find((b) => b.pr === 8)?.until ?? 0;
          const meant =
            pace === undefined ? 0 : Math.min(Math.max(pace.hold, of8), T0 + REPLIES_HOLD_MOST_MS);
          expect(due, text).toEqual(Option.some(meant));
        }
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("an end a delivery handed on is due now, while its review is open", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      const at = { review: r.id, kind: "review", attempt: c.claim } as const;
      yield* store.attemptAwaited(at, T0);
      expect(yield* store.attemptDelivered(at, HEAD, "{}", { kind: "conclude" }, T0 + 1)).toBe(
        "due",
      );
      expect(yield* store.dueAt(LEASE)).toEqual(Option.some(0));
      // Its review no longer open, its end due all the same: nothing for the conclusion, as
      // `endsDue` reads it.
      yield* exec("UPDATE reviews SET status = 'approved' WHERE id = ?", r.id);
      expect(yield* store.dueAt(LEASE)).toEqual(Option.none());
      expect(yield* store.endsDue(T0 + 1_000_000)).toEqual([]);
      yield* exec("UPDATE reviews SET status = 'running' WHERE id = ?", r.id);
      // Concluded: none.
      expect(
        yield* store.concludeReview(
          r.id,
          { kind: "due", attempt: c.claim },
          { kind: "done", done: ending("failed"), settles: [] },
          T0 + 2,
        ),
      ).toBe(true);
      expect(yield* store.dueAt(LEASE)).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("an end due is due now though its review waits a minute, pending", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      const at = { review: r.id, kind: "review", attempt: c.claim } as const;
      yield* store.attemptAwaited(at, T0);
      expect(yield* store.waitReview(r.id, c.claim, 60_000, T0)).toBe(true);
      expect(yield* store.dueAt(LEASE)).toEqual(Option.some(T0 + 60_000));
      expect(yield* store.attemptDelivered(at, HEAD, "{}", { kind: "conclude" }, T0 + 1)).toBe(
        "due",
      );
      expect((yield* store.review(r.id)).pipe(Option.map((v) => v.status))).toEqual(
        Option.some("pending"),
      );
      expect(yield* store.dueAt(LEASE)).toEqual(Option.some(0));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("reads the open reviews through their partial index, as its own query runs", () =>
    Effect.gen(function* () {
      // The statement as the store ran it, its parameters too.
      const ran: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* (yield* ReviewStore).dueAt(LEASE).pipe(
        Effect.provideService(Statement.CurrentTransformer, (self) =>
          Effect.sync(() => {
            ran.push(self.compile());
            return self;
          }),
        ),
      );
      expect(ran).toHaveLength(1);
      const [text, params] = ran[0] ?? ["", []];
      const plan = (yield* exec(
        `EXPLAIN QUERY PLAN ${text}`,
        ...(params as ReadonlyArray<number>),
      )) as ReadonlyArray<{ detail: string }>;
      const detail = plan.map((p) => p.detail).join("\n");
      expect(detail).toContain("USING INDEX reviews_todo");
      expect(detail).not.toMatch(/SCAN reviews(?! USING)/);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuses a lease of none", () =>
    Effect.gen(function* () {
      expect(yield* Effect.flip((yield* ReviewStore).dueAt(-1))).toBeInstanceOf(StoreError);
    }).pipe(Effect.provide(Stores)),
  );
});

/** An end handed to the conclusion at `at`: its review, and the claim its attempt was of. */
const endDue = (pr: PrNumber = PR, at = T0 + 1) =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    const r = yield* store.startReview(pr, HEAD, "main", Option.none(), Option.none(), T0);
    const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
    const attempt = { review: r.id, kind: "review", attempt: c.claim } as const;
    yield* store.attemptAwaited(attempt, T0);
    expect(yield* store.attemptDelivered(attempt, HEAD, "{}", { kind: "conclude" }, at)).toBe(
      "due",
    );
    return c;
  });

describe("an end due's tries", () => {
  it.effect("are listed once their time has come, and the repo's due time is it", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const c = yield* endDue();
      // Never tried: due at once.
      expect((yield* store.endsDue(T0 + 1)).map((e) => [e.review, e.wait])).toEqual([
        [c.id, Option.none()],
      ]);
      expect(yield* store.dueAt(LEASE)).toEqual(Option.some(0));
      expect(yield* store.endTried(c.id, c.claim, 60_000, T0 + 60_002)).toBe(true);
      expect(yield* store.endsDue(T0 + 60_001)).toEqual([]);
      expect(yield* store.dueAt(LEASE)).toEqual(Option.some(T0 + 60_002));
      expect((yield* store.endsDue(T0 + 60_002)).map((e) => [e.review, e.wait])).toEqual([
        [c.id, Option.some(60_000)],
      ]);
      // A later try's keeps its own.
      expect(yield* store.endTried(c.id, c.claim, 120_000, T0 + 180_002)).toBe(true);
      expect(yield* store.dueAt(LEASE)).toEqual(Option.some(T0 + 180_002));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("are kept only while that end is due and its review open", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const c = yield* endDue();
      // Another attempt's: none due.
      expect(yield* store.endTried(c.id, c.claim + 1, 60_000, T0 + 60_000)).toBe(false);
      // A review no longer open: not kept.
      yield* exec("UPDATE reviews SET status = 'approved' WHERE id = ?", c.id);
      expect(yield* store.endTried(c.id, c.claim, 60_000, T0 + 60_000)).toBe(false);
      yield* exec("UPDATE reviews SET status = 'running' WHERE id = ?", c.id);
      // Concluded: none due.
      expect(
        yield* store.concludeReview(
          c.id,
          { kind: "due", attempt: c.claim },
          { kind: "done", done: ending("failed"), settles: [] },
          T0 + 2,
        ),
      ).toBe(true);
      expect(yield* store.endTried(c.id, c.claim, 60_000, T0 + 60_000)).toBe(false);
      const [row] = yield* exec(
        "SELECT conclusion_wait, conclusion_next_at FROM review_attempts WHERE review = ?",
        c.id,
      );
      expect(row).toEqual({ conclusion_wait: null, conclusion_next_at: null });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("are not kept for an attempt whose delivery handed no end on, its review open", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      const at = { review: r.id, kind: "review", attempt: c.claim } as const;
      yield* store.attemptAwaited(at, T0);
      // Retried: its review pending again, its attempt concluded, no end due.
      expect(
        yield* store.attemptDelivered(
          at,
          HEAD,
          "{}",
          { kind: "retry", error: "502", after: 1, below: 3 },
          T0 + 1,
        ),
      ).toBe("retried");
      expect(yield* store.endTried(r.id, c.claim, 60_000, T0 + 60_000)).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuses a wait of none, and a time before none", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const c = yield* endDue();
      const calls: ReadonlyArray<Effect.Effect<unknown, StoreError>> = [
        store.endTried(c.id, c.claim, 0, T0),
        store.endTried(c.id, c.claim, 60_000, -1),
        store.endsDue(-1),
      ];
      for (const call of calls) expect(yield* Effect.flip(call)).toBeInstanceOf(StoreError);
    }).pipe(Effect.provide(Stores)),
  );
});

describe("when a review began waiting to start", () => {
  it.effect("is when it was asked for, and again when it is revived, retried, or run again", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      expect(yield* store.waitingSince(999)).toEqual(Option.none());
      const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
      expect(yield* store.waitingSince(r.id)).toEqual(Option.some(T0));
      // Claimed, waited and retried while it waits to start: the same wait.
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 1));
      expect(yield* store.waitReview(c.id, c.claim, 1, T0 + 2)).toBe(true);
      expect(yield* store.waitingSince(r.id)).toEqual(Option.some(T0));
      // Dropped stale, then asked for again: waiting from then.
      const d = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 3));
      expect(yield* store.staleReview(d.id, d.claim, T0 + 4)).toBe(true);
      yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0 + 5);
      expect(yield* store.waitingSince(r.id)).toEqual(Option.some(T0 + 5));
      // A run's delivery that retries it: waiting again from then.
      const e = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 6));
      const at = { review: r.id, kind: "review", attempt: e.claim } as const;
      yield* store.attemptAwaited(at, T0 + 6);
      expect(
        yield* store.attemptDelivered(
          at,
          HEAD,
          "{}",
          { kind: "retry", error: "502", after: 1, below: 3 },
          T0 + 7,
        ),
      ).toBe("retried");
      expect(yield* store.waitingSince(r.id)).toEqual(Option.some(T0 + 7));
      // Ended failed, then retried by its author: waiting from then.
      const f = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 8));
      expect(yield* store.finishReview(f.id, f.claim, ending("failed"), T0 + 8)).toBe(true);
      expect(yield* store.retryAuthorReview(r.id, HEAD, "main", 5, T0 + 9)).toBe(true);
      expect(yield* store.waitingSince(r.id)).toEqual(Option.some(T0 + 9));
    }).pipe(Effect.provide(Stores)),
  );
});

describe("the repo's due time is one a pass acts on", () => {
  const NOW = T0 + 10 * 3_600_000;
  type Open = "pending" | "pending later" | "running, its lease past" | "running";
  type End = "none" | "never tried" | "its time past" | "its time ahead";
  type Sibling = "none" | "pending" | "running, its lease past";
  /** A review row on PR `pr`, as `open` says. */
  const review = (pr: number, head: string, open: Open | "pending" | Sibling) => {
    const [status, claimedAt, retryAt] =
      open === "pending"
        ? ["pending", null, null]
        : open === "pending later"
          ? ["pending", null, NOW + 60_000]
          : open === "running"
            ? ["running", NOW - 1_000, null]
            : ["running", NOW - LEASE - 1, null];
    return exec(
      `INSERT INTO reviews (number, head_sha, status, claim, claimed_at, retry_at, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?) RETURNING id`,
      pr,
      head,
      status as string,
      claimedAt as unknown as number,
      retryAt as unknown as number,
      T0,
      T0,
    ) as Effect.Effect<ReadonlyArray<{ id: number }>, unknown>;
  };
  const endOn = (id: number, end: End) =>
    end === "none"
      ? Effect.void
      : exec(
          `INSERT INTO review_attempts (review, kind, question, attempt, awaited_at, concluded_at,
             delivery, conclusion_due, conclusion_wait, conclusion_next_at)
           VALUES (?, 'review', '', 1, ?, ?, '{}', 1, ?, ?)`,
          id,
          T0,
          T0 + 1,
          (end === "never tried" ? null : 60_000) as unknown as number,
          (end === "never tried"
            ? null
            : end === "its time past"
              ? NOW - 1
              : NOW + 60_000) as unknown as number,
        );

  it.effect(
    "whenever it answers a time at or before now, the claim takes a review or an end is listed",
    () =>
      Effect.gen(function* () {
        let states = 0;
        let acted = 0;
        for (const open of [
          "pending",
          "pending later",
          "running, its lease past",
          "running",
        ] as const)
          for (const end of ["none", "never tried", "its time past", "its time ahead"] as const)
            for (const sibling of ["none", "pending", "running, its lease past"] as const)
              for (const other of [false, true])
                yield* Effect.gen(function* () {
                  states++;
                  const store = yield* ReviewStore;
                  const [a] = yield* review(7, "a".repeat(40), open);
                  yield* endOn(a?.id ?? 0, end);
                  if (sibling !== "none") yield* review(7, "b".repeat(40), sibling);
                  if (other) yield* review(8, "c".repeat(40), "pending later");
                  const state = JSON.stringify({ open, end, sibling, other });
                  const due = yield* store.dueAt(LEASE);
                  if (Option.isNone(due) || due.value > NOW) return;
                  acted++;
                  const listed = (yield* store.endsDue(NOW)).length > 0;
                  const claimed = Option.isSome(yield* store.claimReview(LEASE, NOW));
                  expect(listed || claimed, state).toBe(true);
                }).pipe(Effect.provide(Stores));
        expect(states).toBe(96);
        // The property was tested, not passed for want of a due time.
        expect(acted).toBeGreaterThan(20);
      }),
  );

  it.effect("an end whose next try is past its review's lease: its time, not the lease's", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const c = yield* endDue();
      expect(yield* store.endTried(c.id, c.claim, 2 * LEASE, T0 + 2 * LEASE)).toBe(true);
      // The review's lease is past at T0 + LEASE; the claim would not take it, its end due.
      expect(yield* store.claimReview(LEASE, T0 + LEASE + 1)).toEqual(Option.none());
      expect(yield* store.dueAt(LEASE)).toEqual(Option.some(T0 + 2 * LEASE));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("an end due on a review pending again: its time, not the review's", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      const at = { review: r.id, kind: "review", attempt: c.claim } as const;
      yield* store.attemptAwaited(at, T0);
      expect(yield* store.waitReview(r.id, c.claim, 1, T0)).toBe(true);
      expect(yield* store.attemptDelivered(at, HEAD, "{}", { kind: "conclude" }, T0 + 1)).toBe(
        "due",
      );
      expect(yield* store.endTried(r.id, c.claim, 60_000, T0 + 60_000)).toBe(true);
      expect(yield* store.dueAt(LEASE)).toEqual(Option.some(T0 + 60_000));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("a newer review pending on the PR of an end due: the end's time, not at once", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const c = yield* endDue();
      expect(yield* store.endTried(c.id, c.claim, 60_000, T0 + 60_000)).toBe(true);
      yield* store.startReview(PR, "n".repeat(40), "main", Option.none(), Option.none(), T0 + 2);
      expect(yield* store.claimReview(LEASE, T0 + 3)).toEqual(Option.none());
      expect(yield* store.dueAt(LEASE)).toEqual(Option.some(T0 + 60_000));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("an end concluded takes its schedule with it", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const c = yield* endDue();
      expect(yield* store.endTried(c.id, c.claim, 60_000, T0 + 60_000)).toBe(true);
      expect(
        yield* store.concludeReview(
          c.id,
          { kind: "due", attempt: c.claim },
          { kind: "done", done: ending("failed"), settles: [] },
          T0 + 60_000,
        ),
      ).toBe(true);
      const [row] = yield* exec(
        "SELECT conclusion_due, conclusion_wait, conclusion_next_at FROM review_attempts WHERE review = ?",
        c.id,
      );
      expect(row).toEqual({ conclusion_due: 0, conclusion_wait: null, conclusion_next_at: null });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("keeps an end's try on its review pending again", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      const at = { review: r.id, kind: "review", attempt: c.claim } as const;
      yield* store.attemptAwaited(at, T0);
      expect(yield* store.waitReview(r.id, c.claim, 1, T0)).toBe(true);
      yield* store.attemptDelivered(at, HEAD, "{}", { kind: "conclude" }, T0 + 1);
      expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("pending");
      expect(yield* store.endTried(r.id, c.claim, 60_000, T0 + 60_000)).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );
});

describe("a post owed again", () => {
  const MAX = MAX_POST_ROUNDS;
  /** How the review's post ended, its round, and when it was last owed, as its row keeps them. */
  const postOf = (id: number) =>
    exec("SELECT post_ended, post_round, post_owed_at FROM reviews WHERE id = ?", id);

  it.effect(
    "dropped: kept as dropped; owed again only while nothing is owed, its round and time listed with it",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const id = yield* owed(PR, HEAD, ending("changes"));
        // Tried and begun before it was dropped: owed again untried and unbegun.
        expect(yield* store.postTried(id, 1, T0 + 2)).toBe(true);
        expect(yield* store.postBegun(id, 1)).toBe(true);
        expect(yield* store.postDone(id, 1, T0 + 3, "dropped")).toBe(true);
        expect(Option.getOrThrow(yield* store.review(id)).postEnded).toBe("dropped");
        // Never owed again: the record carries no round.
        expect(Option.getOrThrow(yield* store.review(id)).postRound).toBeUndefined();
        expect(yield* store.reowePost(id, T0 + 4)).toBe(true);
        expect(yield* store.postsDue).toEqual([{ review: id, end: 1, round: 1, owedAt: T0 + 4 }]);
        expect(Option.getOrThrow(yield* store.review(id)).postEnded).toBeUndefined();
        expect(Option.getOrThrow(yield* store.review(id)).postRound).toBe(1);
        // Owed already: not owed again.
        expect(yield* store.reowePost(id, T0 + 5)).toBe(false);
        // Posted: nothing to owe again.
        expect(yield* store.postDone(id, 1, T0 + 6)).toBe(true);
        expect(yield* store.reowePost(id, T0 + 7)).toBe(false);
        expect(yield* postOf(id)).toEqual([
          { post_ended: null, post_round: 1, post_owed_at: T0 + 4 },
        ]);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "owed again only where nothing is owed, and untried whatever its row kept of a try",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        // A row owing its post, though it says dropped: not owed again over it.
        const a = yield* owed();
        yield* exec("UPDATE reviews SET post_ended = 'dropped' WHERE id = ?", a);
        expect(yield* store.reowePost(a, T0 + 2)).toBe(false);
        expect(yield* postOf(a)).toEqual([
          { post_ended: "dropped", post_round: 0, post_owed_at: null },
        ]);
        // A dropped row that kept a try's time: owed again, untried.
        const b = yield* owed(8 as PrNumber);
        expect(yield* store.postDone(b, 1, T0 + 2, "dropped")).toBe(true);
        yield* exec("UPDATE reviews SET post_tried_at = ? WHERE id = ?", T0 + 2, b);
        expect(yield* store.reowePost(b, T0 + 3)).toBe(true);
        expect((yield* store.postsDue).find((p) => p.review === b)).toEqual({
          review: b,
          end: 1,
          round: 1,
          owedAt: T0 + 3,
        });
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "a review that asks, dropped: owed again, at the time it is owed again; an id or time of none refused",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const id = yield* owed(PR, HEAD, ending("asks"));
        expect(yield* store.postDone(id, 1, T0 + 2, "dropped")).toBe(true);
        expect(yield* store.reowePost(id, T0 + 4)).toBe(true);
        const r = Option.getOrThrow(yield* store.review(id));
        expect([r.status, r.updatedAt]).toEqual(["asks", new Date(T0 + 4).toISOString()]);
        expect(yield* store.postsDue).toEqual([{ review: id, end: 1, round: 1, owedAt: T0 + 4 }]);
        for (const call of [store.reowePost(-1, T0), store.reowePost(id, -1)])
          expect(yield* Effect.flip(call)).toBeInstanceOf(StoreError);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("owed again at most a few rounds: past the last, not owed again", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* owed();
      for (let round = 1; round <= MAX; round++) {
        expect(yield* store.postDone(id, 1, T0 + round, "dropped"), `${round}`).toBe(true);
        expect(yield* store.reowePost(id, T0 + round), `${round}`).toBe(true);
      }
      expect(yield* store.postDone(id, 1, T0 + 9, "dropped")).toBe(true);
      expect(yield* store.reowePost(id, T0 + 10)).toBe(false);
      expect(yield* postOf(id)).toEqual([
        { post_ended: "dropped", post_round: MAX, post_owed_at: T0 + MAX },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "never owed again where it was given up, or of its own review alone, or of one not concluded",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const a = yield* owed();
        const b = yield* owed(8 as PrNumber);
        expect(yield* store.postDone(a, 1, T0 + 2, "given_up")).toBe(true);
        expect(yield* store.postDone(b, 1, T0 + 2, "dropped")).toBe(true);
        expect(yield* store.reowePost(a, T0 + 3)).toBe(false);
        // A review not concluded, whatever its row says of a post: not owed again.
        const c = yield* store.startReview(
          9 as PrNumber,
          HEAD,
          "main",
          Option.none(),
          Option.none(),
          T0 + 3,
        );
        yield* exec("UPDATE reviews SET post_ended = 'dropped' WHERE id = ?", c.id);
        expect(yield* store.reowePost(c.id, T0 + 4)).toBe(false);
        // The one dropped, owed again: the others as they were.
        expect(yield* store.reowePost(b, T0 + 5)).toBe(true);
        expect((yield* store.postsDue).map((p) => p.review)).toEqual([b]);
        expect(yield* postOf(a)).toEqual([
          { post_ended: "given_up", post_round: 0, post_owed_at: null },
        ]);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "how it ended, its round and its time cleared as the review moves on: a retry and its end, an approval",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const set = (id: number, ended: string) =>
          exec(
            "UPDATE reviews SET post_ended = ?, post_round = 3, post_owed_at = ? WHERE id = ?",
            ended,
            T0,
            id,
          );
        // The author's retry, then its new end.
        const id = yield* owed();
        expect(yield* store.postDone(id, 1, T0 + 2)).toBe(true);
        yield* set(id, "given_up");
        expect(yield* store.retryAuthorReview(id, HEAD, "main", 5, T0 + 3)).toBe(true);
        expect(yield* postOf(id)).toEqual([
          { post_ended: null, post_round: 0, post_owed_at: null },
        ]);
        const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 4));
        yield* set(id, "dropped");
        expect(
          yield* store.concludeReview(
            c.id,
            { kind: "claim", claim: c.claim },
            { kind: "done", done: ending("failed"), settles: [] },
            T0 + 5,
          ),
        ).toBe(true);
        expect(yield* postOf(id)).toEqual([
          { post_ended: null, post_round: 0, post_owed_at: null },
        ]);
        // Approved as its findings were withdrawn, nothing seen of GitHub: a drop kept, so its
        // post still goes out; a give-up no longer so.
        const w = yield* owed(8 as PrNumber, HEAD, ending("changes"));
        expect(yield* store.postDone(w, 1, T0 + 2, "dropped")).toBe(true);
        expect(yield* store.withdrawFinding(w, "f1", "wrong", T0 + 3)).toEqual(
          Option.some("approved"),
        );
        expect((yield* postOf(w))[0]).toMatchObject({ post_ended: "dropped" });
        const g = yield* owed(10 as PrNumber, HEAD, ending("changes"));
        expect(yield* store.postDone(g, 1, T0 + 2, "given_up")).toBe(true);
        expect(yield* store.withdrawFinding(g, "f1", "wrong", T0 + 3)).toEqual(
          Option.some("approved"),
        );
        expect((yield* postOf(g))[0]).toMatchObject({ post_ended: null });
        // Approved as its threads were resolved, nothing open on GitHub: both cleared.
        const resolved = yield* owed(11 as PrNumber, HEAD, ending("changes"));
        yield* store.markThreaded(resolved, ["f1"], T0 + 2);
        expect(yield* store.postDone(resolved, 1, T0 + 2, "dropped")).toBe(true);
        expect(yield* store.approveResolved(resolved, T0 + 3)).toBe(true);
        expect((yield* postOf(resolved))[0]).toMatchObject({ post_ended: null });
        // A post given up, likewise cleared by it.
        const resolvedGiven = yield* owed(15 as PrNumber, HEAD, ending("changes"));
        yield* store.markThreaded(resolvedGiven, ["f1"], T0 + 2);
        expect(yield* store.postDone(resolvedGiven, 1, T0 + 2, "given_up")).toBe(true);
        expect(yield* store.approveResolved(resolvedGiven, T0 + 3)).toBe(true);
        expect((yield* postOf(resolvedGiven))[0]).toMatchObject({ post_ended: null });
        // An edit that leaves an approved review approved: its drop kept.
        const approved = yield* owed(12 as PrNumber, HEAD, ending("approved"));
        expect(yield* store.postDone(approved, 1, T0 + 2, "dropped")).toBe(true);
        yield* store.settleFindings(approved, [], T0 + 3);
        expect((yield* postOf(approved))[0]).toMatchObject({ post_ended: "dropped" });
        // A finding withdrawn with another still sent back: still changes, its drop kept.
        const two = yield* owed(
          9 as PrNumber,
          HEAD,
          ending("changes", {
            findings: [judged("f1", { sent_back: true }), judged("f2", { sent_back: true })],
          }),
        );
        expect(yield* store.postDone(two, 1, T0 + 2, "dropped")).toBe(true);
        expect(yield* store.withdrawFinding(two, "f1", "wrong", T0 + 3)).toEqual(
          Option.some("changes"),
        );
        expect((yield* postOf(two))[0]).toMatchObject({ post_ended: "dropped" });
        // Likewise for a post given up: a withdrawal that leaves it changes keeps the mark.
        const twoGiven = yield* owed(
          13 as PrNumber,
          HEAD,
          ending("changes", {
            findings: [judged("f1", { sent_back: true }), judged("f2", { sent_back: true })],
          }),
        );
        expect(yield* store.postDone(twoGiven, 1, T0 + 2, "given_up")).toBe(true);
        expect(yield* store.withdrawFinding(twoGiven, "f1", "wrong", T0 + 3)).toEqual(
          Option.some("changes"),
        );
        expect((yield* postOf(twoGiven))[0]).toMatchObject({ post_ended: "given_up" });
        // Approved already by a person, a finding then withdrawn: it was approved before, and its
        // mark stands.
        const answered = yield* owed(14 as PrNumber, HEAD, ending("changes"));
        expect(yield* store.postDone(answered, 1, T0 + 2)).toBe(true);
        yield* exec(
          "UPDATE reviews SET status = 'approved', answered_by = 'mona', post_ended = 'given_up' WHERE id = ?",
          answered,
        );
        expect(yield* store.withdrawFinding(answered, "f1", "wrong", T0 + 4)).toEqual(
          Option.some("approved"),
        );
        expect((yield* postOf(answered))[0]).toMatchObject({ post_ended: "given_up" });
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "a person's answer that approves: a post given up no longer so; one dropped still owed again",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const answer = (status: "approved" | "changes") =>
          ({ answers: new Map(), by: "mona", note: "", status }) as unknown as ReviewAnswers;
        const given = yield* owed(PR, HEAD, ending("asks"));
        expect(yield* store.postDone(given, 1, T0 + 2, "given_up")).toBe(true);
        expect(yield* store.answerReview(given, answer("approved"), T0 + 3)).toBe(true);
        expect((yield* postOf(given))[0]).toMatchObject({ post_ended: null });
        const kept = yield* owed(8 as PrNumber, HEAD, ending("asks"));
        expect(yield* store.postDone(kept, 1, T0 + 2, "given_up")).toBe(true);
        expect(yield* store.answerReview(kept, answer("changes"), T0 + 3)).toBe(true);
        expect((yield* postOf(kept))[0]).toMatchObject({ post_ended: "given_up" });
        const dropped = yield* owed(9 as PrNumber, HEAD, ending("asks"));
        expect(yield* store.postDone(dropped, 1, T0 + 2, "dropped")).toBe(true);
        expect(yield* store.answerReview(dropped, answer("approved"), T0 + 3)).toBe(true);
        expect(yield* store.reowePost(dropped, T0 + 4)).toBe(true);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("its columns refuse an end of no kind, and a round or a time below none", () =>
    Effect.gen(function* () {
      const id = yield* owed();
      for (const [column, value] of [
        ["post_ended", "lost"],
        ["post_round", -1],
        ["post_owed_at", -1],
      ] as const)
        expect(
          Exit.isFailure(
            yield* Effect.exit(exec(`UPDATE reviews SET ${column} = ? WHERE id = ?`, value, id)),
          ),
          column,
        ).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );
});

describe("a given-up post owed again by its author", () => {
  /** What the row keeps of the review, its post and its author's retries. */
  const rowOf = (id: number) =>
    exec(
      `SELECT status, error, summary, answered_by, post_due, post_ended, post_begun, post_tried_at,
        post_owed_at, post_round, author_attempts, updated_at FROM reviews WHERE id = ?`,
      id,
    );
  /** The line an owing says, keyed by the test as the review package keys it. */
  const said = (end: number, round: number) => ({
    pr: PR,
    kind: "review-post-retried",
    message: "its author asked for it again",
    key: `retry:${end}:${round}`,
  });

  it.effect(
    "owed again: the post's columns and the retries' count alone, its round on, owed from now, said in the same commit",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const repo = yield* RepoStore;
        const id = yield* owed(PR, HEAD, ending("changes"));
        expect(yield* store.postTried(id, 1, T0 + 2)).toBe(true);
        expect(yield* store.postBegun(id, 1)).toBe(true);
        expect(yield* store.postDone(id, 1, T0 + 3, "given_up")).toBe(true);
        const before = Option.getOrThrow(yield* store.review(id));
        expect(yield* reowePostSaying(store, repo)(id, HEAD, "main", 3, T0 + 4, said)).toEqual({
          kind: "done",
          end: 1,
          round: 1,
        });
        expect(yield* rowOf(id)).toEqual([
          {
            status: "changes",
            error: null,
            summary: "",
            answered_by: null,
            post_due: 1,
            post_ended: null,
            post_begun: null,
            post_tried_at: null,
            post_owed_at: T0 + 4,
            post_round: 1,
            author_attempts: 1,
            updated_at: T0 + 4,
          },
        ]);
        // The review as it concluded: its findings, status and claim untouched, nothing to run.
        const after = Option.getOrThrow(yield* store.review(id));
        expect([before.postEnded, before.postDue, after.postEnded, after.postDue]).toEqual([
          "given_up",
          undefined,
          undefined,
          true,
        ]);
        expect([after.findings, after.status, after.claim, after.ends]).toEqual([
          before.findings,
          before.status,
          before.claim,
          before.ends,
        ]);
        expect(yield* store.claimReview(LEASE, T0 + 5)).toEqual(Option.none());
        expect(yield* store.postsDue).toEqual([{ review: id, end: 1, round: 1, owedAt: T0 + 4 }]);
        expect(yield* repo.recordedAt("retry:1:1")).toEqual(Option.some(T0 + 4));
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "refused at its author's retries' limit, which a run's retries share: nothing written",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const repo = yield* RepoStore;
        const id = yield* owed(PR, HEAD, ending("changes"));
        expect(yield* store.postDone(id, 1, T0 + 2, "given_up")).toBe(true);
        yield* exec("UPDATE reviews SET author_attempts = 3 WHERE id = ?", id);
        const before = yield* rowOf(id);
        expect(yield* reowePostSaying(store, repo)(id, HEAD, "main", 3, T0 + 4, said)).toEqual({
          kind: "limit",
        });
        expect(yield* rowOf(id)).toEqual(before);
        expect(yield* repo.recordedAt("retry:1:1")).toEqual(Option.none());
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "refused, as changed, where its post was not given up, or a person answered it, or the head or the review moved on",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const repo = yield* RepoStore;
        const owing = yield* owed(PR, HEAD, ending("changes"));
        const dropped = yield* owed(8 as PrNumber, HEAD, ending("changes"));
        expect(yield* store.postDone(dropped, 1, T0 + 2, "dropped")).toBe(true);
        const posted = yield* owed(9 as PrNumber, HEAD, ending("changes"));
        expect(yield* store.postDone(posted, 1, T0 + 2)).toBe(true);
        const answered = yield* owed(10 as PrNumber, HEAD, ending("asks"));
        expect(yield* store.postDone(answered, 1, T0 + 2, "given_up")).toBe(true);
        yield* exec("UPDATE reviews SET answered_by = 'mona' WHERE id = ?", answered);
        const otherHead = yield* owed(12 as PrNumber, HEAD, ending("changes"));
        expect(yield* store.postDone(otherHead, 1, T0 + 2, "given_up")).toBe(true);
        const pending = yield* store.startReview(
          11 as PrNumber,
          HEAD,
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        yield* exec("UPDATE reviews SET post_ended = 'given_up' WHERE id = ?", pending.id);
        for (const [id, head] of [
          [owing, HEAD],
          [dropped, HEAD],
          [posted, HEAD],
          [answered, HEAD],
          [pending.id, HEAD],
          [otherHead, "b".repeat(40)],
        ] as const) {
          const before = yield* rowOf(id);
          expect(
            yield* reowePostSaying(store, repo)(id, head, "main", 3, T0 + 4, said),
            `${id}`,
          ).toEqual({
            kind: "changed",
          });
          expect(yield* rowOf(id), `${id}`).toEqual(before);
        }
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("owed again past the rounds' cap: its author's retries bound it, not the cap", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      const id = yield* owed(PR, HEAD, ending("changes"));
      expect(yield* store.postDone(id, 1, T0 + 2, "given_up")).toBe(true);
      yield* exec("UPDATE reviews SET post_round = ? WHERE id = ?", MAX_POST_ROUNDS, id);
      expect(yield* reowePostSaying(store, repo)(id, HEAD, "main", 3, T0 + 4, said)).toEqual({
        kind: "done",
        end: 1,
        round: MAX_POST_ROUNDS + 1,
      });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("its line not kept, nothing owed again: one commit", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      const id = yield* owed(PR, HEAD, ending("changes"));
      expect(yield* store.postDone(id, 1, T0 + 2, "given_up")).toBe(true);
      const before = yield* rowOf(id);
      const failing = {
        ...repo,
        record: () => Effect.fail(new StoreError({ message: "the activity is full" })),
      };
      expect(
        Exit.isFailure(
          yield* Effect.exit(reowePostSaying(store, failing)(id, HEAD, "main", 3, T0 + 4, said)),
        ),
      ).toBe(true);
      expect(yield* rowOf(id)).toEqual(before);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuses a review id, an attempts' limit or a time that is none", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      for (const call of [
        store.reowePostForAuthor(-1, HEAD, "main", 3, T0),
        store.reowePostForAuthor(1, HEAD, "main", -1, T0),
        store.reowePostForAuthor(1, HEAD, "main", 3, -1),
      ])
        expect(yield* Effect.flip(call)).toBeInstanceOf(StoreError);
    }).pipe(Effect.provide(Stores)),
  );
});
