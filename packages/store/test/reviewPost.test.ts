// The post's door (`postsDue`, `postDone`, `postDoneSaying`): a post owed listed with the end it
// is owed for (the review's count of ends), and settled only for that end, once, whatever moves
// the review's claim meanwhile. Each test ends with what `seen` reads: the review's row (status,
// claim, ends, post owed), the posts listed, and the PR's activity.

import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, Review } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Statement from "effect/sql/Statement";
import { RepoStore } from "../src/RepoStore.ts";
import { type ReviewAnswers, type ReviewDone, ReviewStore } from "../src/ReviewStore.ts";
import { concludeSaying, finishReviewSaying, postDoneSaying } from "../src/reviewEnd.ts";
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
    yield* store.startReview(pr, head, Option.none(), Option.none(), T0);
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

const RAN_OUT: Review.RanOut = {
  limit: "time",
  budget: {
    provider: "anthropic",
    model: "opus",
    effort: "high",
    depth: "standard",
    timeout_secs: 900,
    max_turns: 101,
  },
};

/** What a revival keeps of a review: who it is, when, and its counts of claims and ends. */
const KEPT = new Set(["id", "created_at", "updated_at", "waiting_since", "claim", "ends"]);

/** The review's row, every column of its table but those `KEPT`, read from the schema. */
const rowOf = (id: number) =>
  Effect.gen(function* () {
    const names = (yield* exec("SELECT name FROM pragma_table_info('reviews')")).map(
      (c) => (c as { name: string }).name,
    );
    const [row] = (yield* exec("SELECT * FROM reviews WHERE id = ?", id)) as Array<
      Record<string, unknown>
    >;
    return Object.fromEntries(names.filter((n) => !KEPT.has(n)).map((n) => [n, row?.[n]]));
  });

/** A review of `HEAD` on `PR` newly started, in a store of its own (not the test's): its row. */
const newlyStarted = Effect.gen(function* () {
  const r = yield* (yield* ReviewStore).startReview(PR, HEAD, Option.none(), Option.none(), T0);
  return yield* rowOf(r.id);
}).pipe(Effect.provide(Layer.fresh(Stores)));

const childrenOf = (id: number) =>
  Effect.gen(function* () {
    const [f] = yield* exec("SELECT count(*) AS n FROM review_findings WHERE review = ?", id);
    const [q] = yield* exec("SELECT count(*) AS n FROM review_questions WHERE review = ?", id);
    return {
      findings: (f as { n: number }).n,
      questions: (q as { n: number }).n,
    };
  });

/**
 * A review of `HEAD` on `PR` holding all an end leaves: retried by its author once, ended asking
 * with a finding, a summary and a refusal, asked a question, nudged, answered, its run's limit and
 * its other times kept, its post owed, tried and begun. Every column set apart from its default.
 */
const concludedFully = () =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    const id = yield* owed();
    expect(yield* store.retryAuthorReview(id, HEAD, 5, T0 + 2)).toBe(true);
    const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 2));
    // Its run awaited, and still awaited when its review ends by its claim.
    expect(
      yield* store.attemptAwaited({ review: id, kind: "review", attempt: c.claim }, T0 + 2),
    ).toBe(true);
    const done = ending("asks", {
      summary: "it reads badly",
      refused: true,
      ranOut: Option.some(RAN_OUT),
    });
    expect(
      yield* store.concludeReview(
        c.id,
        { kind: "claim", claim: c.claim },
        { kind: "done", done, settles: [] },
        T0 + 3,
      ),
    ).toBe(true);
    yield* store.addQuestion(id, "f1", "why?", "mona", T0 + 4);
    // Its question's answer run claimed and awaited, never told.
    const [held, q] = Option.getOrThrow(yield* store.claimQuestion(LEASE, T0 + 4));
    expect(
      yield* store.attemptAwaited(
        { review: id, kind: "answer", question: q.id, attempt: held.claim },
        T0 + 4,
      ),
    ).toBe(true);
    expect(yield* store.nudgeReview(id, T0 + 5)).toBe(true);
    const answers = {
      answers: new Map([["f1", { call: "change", note: "do it" }]]),
      by: "mona",
      note: "old note",
      status: "changes",
    };
    expect(yield* store.answerReview(id, answers as unknown as ReviewAnswers, T0 + 6)).toBe(true);
    yield* exec(
      `UPDATE reviews SET error = 'it failed', retry_at = ?, asked_at = ?,
        answered_at = ?, attempts = 2, claimed_at = ? WHERE id = ?`,
      T0 + 7,
      T0 + 7,
      T0 + 7,
      T0 + 7,
      id,
    );
    expect(yield* store.postTried(id, 2, T0 + 8)).toBe(true);
    expect(yield* store.postBegun(id, 2)).toBe(true);
    const [row] = (yield* exec("SELECT * FROM reviews WHERE id = ?", id)) as Array<
      Record<string, unknown>
    >;
    const fresh = yield* newlyStarted;
    // Nothing but `status` and what it reviews as a review newly started has it.
    for (const [n, v] of Object.entries(fresh))
      if (!["status", "number", "head_sha", "since_head", "diff_id"].includes(n))
        expect(row?.[n], n).not.toEqual(v);
    expect(yield* childrenOf(id)).toEqual({ findings: 1, questions: 1 });
    return id;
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
      expect(yield* store.retryAuthorReview(r, HEAD, 5, T0 + 2)).toBe(true);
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
      yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      expect(
        yield* finishReviewSaying(store, repo)(c.id, c.claim, ending("failed"), T0 + 1, undefined),
      ).toBe(true);
      expect((yield* seen(c.id)).row).toEqual({ status: "failed", claim: 2, ends: 1, post_due: 0 });
      // Dropped as stale, by its worker or by a conclusion: no end.
      yield* store.startReview(8 as PrNumber, "b".repeat(40), Option.none(), Option.none(), T0);
      const s = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      expect(yield* store.staleReview(s.id, s.claim, T0 + 1)).toBe(true);
      yield* store.startReview(9 as PrNumber, "c".repeat(40), Option.none(), Option.none(), T0);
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
      yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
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
      expect(yield* store.retryAuthorReview(c.id, HEAD, 5, T0 + 3)).toBe(true);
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
      const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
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
      yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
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
        expect(yield* store.retryAuthorReview(id, HEAD, 5, T0 + 6)).toBe(true);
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

  it.effect("settled with its review left stale: the review stale, nothing else of it", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* concludedFully();
      expect(yield* store.postDone(id, 2, T0 + 9, true)).toBe(true);
      expect(yield* exec("SELECT status, post_due FROM reviews WHERE id = ?", id)).toEqual([
        { status: "stale", post_due: 0 },
      ]);
      // Settled already: not settled again.
      expect(yield* store.postDone(id, 2, T0 + 10, true)).toBe(false);
      // Stale, it holds nothing of the end dropped: as a review newly started, but stale.
      expect(yield* rowOf(id)).toEqual({ ...(yield* newlyStarted), status: "stale" });
      expect(yield* childrenOf(id)).toEqual({ findings: 0, questions: 0 });
      const kept = Option.getOrThrow(yield* store.review(id));
      expect([kept.findings, kept.summary, kept.error, kept.questions]).toEqual([
        [],
        "",
        Option.none(),
        [],
      ]);
      // Settled without it: its status as it was.
      const other = yield* owed(8 as PrNumber, HEAD, ending("changes"));
      expect(yield* store.postDone(other, 1, T0 + 6)).toBe(true);
      expect(yield* exec("SELECT status FROM reviews WHERE id = ?", other)).toEqual([
        { status: "changes" },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("goes with an author's retry", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* owed();
      expect(yield* store.postTried(id, 1, T0 + 5)).toBe(true);
      expect(yield* store.retryAuthorReview(id, HEAD, 5, T0 + 6)).toBe(true);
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
        yield* store.startReview(8 as PrNumber, "b".repeat(40), Option.none(), Option.none(), T0);
        const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 5));
        expect(yield* store.dueAt(LEASE)).toEqual(Option.some(T0 + 5 + LEASE));
        // Waiting a minute: its retry, sooner than the lease.
        expect(yield* store.waitReview(c.id, c.claim, 60_000, T0 + 6)).toBe(true);
        expect(yield* store.dueAt(LEASE)).toEqual(Option.some(T0 + 6 + 60_000));
        // Pending with no retry: due now.
        yield* store.startReview(9 as PrNumber, "c".repeat(40), Option.none(), Option.none(), T0);
        expect(yield* store.dueAt(LEASE)).toEqual(Option.some(0));
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "the review work due: the reviews' and the ends', and a post owed at its next try, in one read",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const RETRY = 60_000;
        expect(yield* store.workDueAt(LEASE, RETRY)).toEqual(Option.none());
        // A post owed, never tried: due now, where the reviews alone have nothing.
        const id = yield* owed();
        expect(yield* store.dueAt(LEASE)).toEqual(Option.none());
        expect(yield* store.workDueAt(LEASE, RETRY)).toEqual(Option.some(0));
        // Tried and left owed: a retry on at the soonest.
        expect(yield* store.postTried(id, 1, T0 + 5)).toBe(true);
        expect(yield* store.workDueAt(LEASE, RETRY)).toEqual(Option.some(T0 + 5 + RETRY));
        // A running review whose lease runs out first: that.
        yield* store.startReview(8 as PrNumber, "b".repeat(40), Option.none(), Option.none(), T0);
        yield* store.claimReview(LEASE, T0 - LEASE + 10);
        expect(yield* store.workDueAt(LEASE, RETRY)).toEqual(Option.some(T0 + 10));
        // Each part found by its own index: the posts owed by their partial one.
        const plan = (yield* exec(
          `EXPLAIN QUERY PLAN SELECT coalesce(post_tried_at + 60000, 0) FROM reviews WHERE post_due = 1`,
        )) as ReadonlyArray<{ detail: string }>;
        expect(plan.map((p) => p.detail).join("\n")).toContain("reviews_post_due");
        for (const call of [store.workDueAt(-1, RETRY), store.workDueAt(LEASE, -1)])
          expect(yield* Effect.flip(call)).toBeInstanceOf(StoreError);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("an end a delivery handed on is due now, while its review is open", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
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
      const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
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
    const r = yield* store.startReview(pr, HEAD, Option.none(), Option.none(), T0);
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
      const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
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
      const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
      expect(yield* store.waitingSince(r.id)).toEqual(Option.some(T0));
      // Claimed, waited and retried while it waits to start: the same wait.
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 1));
      expect(yield* store.waitReview(c.id, c.claim, 1, T0 + 2)).toBe(true);
      expect(yield* store.waitingSince(r.id)).toEqual(Option.some(T0));
      // Dropped stale, then asked for again: waiting from then.
      const d = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 3));
      expect(yield* store.staleReview(d.id, d.claim, T0 + 4)).toBe(true);
      yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0 + 5);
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
      expect(yield* store.retryAuthorReview(r.id, HEAD, 5, T0 + 9)).toBe(true);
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
      const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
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
      yield* store.startReview(PR, "n".repeat(40), Option.none(), Option.none(), T0 + 2);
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
      const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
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

describe("a review revived", () => {
  it.effect(
    "after its post was dropped: as a review newly started in every column but who it is, its times and its counts, nothing of the old one under it",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const id = yield* concludedFully();
        expect(yield* store.postDone(id, 2, T0 + 9, true)).toBe(true);
        expect(yield* exec("SELECT updated_at FROM reviews WHERE id = ?", id)).toEqual([
          { updated_at: T0 + 9 },
        ]);
        const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0 + 10);
        expect(r.id).toBe(id);
        expect(yield* exec("SELECT updated_at FROM reviews WHERE id = ?", id)).toEqual([
          { updated_at: T0 + 10 },
        ]);
        expect(yield* rowOf(id)).toEqual(yield* newlyStarted);
        expect(yield* childrenOf(id)).toEqual({ findings: 0, questions: 0 });
        // Its counts go on, never back: its next claim and its next end are new.
        expect(yield* exec("SELECT claim, ends FROM reviews WHERE id = ?", id)).toEqual([
          { claim: 5, ends: 2 },
        ]);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "after it went stale running, a retry's error and attempt on it: as a review newly started",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const r = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
        const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
        const at = { review: r.id, kind: "review", attempt: c.claim } as const;
        yield* store.attemptAwaited(at, T0);
        expect(
          yield* store.attemptDelivered(
            at,
            HEAD,
            "{}",
            { kind: "retry", error: "502", after: 1, below: 3 },
            T0 + 1,
          ),
        ).toBe("retried");
        const d = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 2));
        expect(yield* store.staleReview(d.id, d.claim, T0 + 3)).toBe(true);
        expect(yield* exec("SELECT error, attempts FROM reviews WHERE id = ?", r.id)).toEqual([
          { error: "502", attempts: 1 },
        ]);
        yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0 + 4);
        expect(yield* rowOf(r.id)).toEqual(yield* newlyStarted);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("keeps the diff id it had where its start names none, and takes one it names", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(PR, HEAD, Option.some("d1"), Option.none(), T0);
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      expect(yield* store.staleReview(c.id, c.claim, T0 + 1)).toBe(true);
      yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0 + 2);
      expect(yield* exec("SELECT diff_id FROM reviews WHERE id = ?", r.id)).toEqual([
        { diff_id: "d1" },
      ]);
      const e = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 3));
      expect(yield* store.staleReview(e.id, e.claim, T0 + 4)).toBe(true);
      yield* store.startReview(PR, HEAD, Option.some("d2"), Option.none(), T0 + 5);
      expect(yield* exec("SELECT diff_id, status FROM reviews WHERE id = ?", r.id)).toEqual([
        { diff_id: "d2", status: "pending" },
      ]);
    }).pipe(Effect.provide(Stores)),
  );
});

/**
 * Every table whose rows refer to a review, and what a drop does to the dropped review's rows:
 * - `review_findings`, its findings: deleted, as a review newly started has none.
 * - `review_questions`, its questions: deleted. Their ids start again at `q1` on the review revived.
 * - `review_attempts`, the runs it asked, a review's and its answers': concluded, never deleted.
 *   Each is keyed by its claim, which never repeats, so a run of the revived review is a row of its
 *   own; and a run of the dropped review told later finds its row concluded, a replay.
 */
const AT_A_DROP: Readonly<Record<string, "deleted" | "concluded">> = {
  review_findings: "deleted",
  review_questions: "deleted",
  review_attempts: "concluded",
};

/** The tables whose rows refer to a review, from the schema: by a column named for it, or a key. */
const referringToAReview = Effect.gen(function* () {
  const tables = (yield* exec(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'reviews' ORDER BY name",
  )) as Array<{ name: string }>;
  const out: Array<string> = [];
  for (const { name } of tables) {
    const columns = (yield* exec("SELECT name FROM pragma_table_info(?)", name)) as Array<{
      name: string;
    }>;
    const keys = (yield* exec(
      'SELECT "table" AS t FROM pragma_foreign_key_list(?)',
      name,
    )) as Array<{
      t: string;
    }>;
    if (columns.some((c) => /^review(_id)?$/.test(c.name)) || keys.some((k) => k.t === "reviews"))
      out.push(name);
  }
  return out;
});

describe("a drop leaves nothing of the dropped review open", () => {
  it.effect(
    "every table that refers to a review is named with what a drop does to it, and the drop does it",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        expect(yield* referringToAReview).toEqual(Object.keys(AT_A_DROP).sort());
        const id = yield* concludedFully();
        expect(
          yield* exec(
            "SELECT count(*) AS n FROM review_attempts WHERE review = ? AND concluded_at IS NULL",
            id,
          ),
        ).toEqual([{ n: 2 }]);
        expect(yield* store.postDone(id, 2, T0 + 9, true)).toBe(true);
        for (const [table, does] of Object.entries(AT_A_DROP)) {
          const [left] = (yield* exec(
            `SELECT count(*) AS n FROM ${table} WHERE review = ?${does === "concluded" ? " AND concluded_at IS NULL" : ""}`,
            id,
          )) as Array<{ n: number }>;
          expect(left?.n, table).toBe(0);
        }
        // Concluded, not gone: each run keeps its row, under its claim.
        expect(
          yield* exec(
            "SELECT kind, concluded_at FROM review_attempts WHERE review = ? ORDER BY kind",
            id,
          ),
        ).toEqual([
          { kind: "answer", concluded_at: T0 + 9 },
          { kind: "review", concluded_at: T0 + 9 },
        ]);
        expect(yield* store.attemptsAwaiting(id)).toEqual([]);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "a run of the dropped review still going, told later: a replay, nothing of it reaching the review revived",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const id = yield* concludedFully();
        const [run] = (yield* exec(
          "SELECT attempt FROM review_attempts WHERE review = ? AND kind = 'review'",
          id,
        )) as Array<{ attempt: number }>;
        expect(yield* store.postDone(id, 2, T0 + 9, true)).toBe(true);
        yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0 + 10);
        const at = { review: id, kind: "review", attempt: run?.attempt ?? 0 } as const;
        expect(yield* store.attemptDelivered(at, HEAD, "{}", { kind: "conclude" }, T0 + 11)).toBe(
          "replayed",
        );
        expect(yield* store.endsDue(10)).toEqual([]);
        expect(yield* exec("SELECT status FROM reviews WHERE id = ?", id)).toEqual([
          { status: "pending" },
        ]);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("its deletes are its own: another review's findings and questions are kept", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* concludedFully();
      const other = yield* owed(8 as PrNumber, HEAD, ending("asks"));
      yield* store.addQuestion(other, "f1", "and this?", "mona", T0 + 2);
      expect(yield* store.postDone(id, 2, T0 + 9, true)).toBe(true);
      yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0 + 10);
      expect(yield* childrenOf(other)).toEqual({ findings: 1, questions: 1 });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "its runs not concluded, the drop is undone whole: the review as it was, owed still",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const id = yield* concludedFully();
        const before = yield* exec("SELECT * FROM reviews WHERE id = ?", id);
        yield* exec(
          "CREATE TRIGGER refuse_attempts BEFORE UPDATE ON review_attempts BEGIN SELECT RAISE(ABORT, 'refused'); END",
        );
        expect(Exit.isFailure(yield* Effect.exit(store.postDone(id, 2, T0 + 9, true)))).toBe(true);
        expect(yield* exec("SELECT * FROM reviews WHERE id = ?", id)).toEqual(before);
        expect(yield* childrenOf(id)).toEqual({ findings: 1, questions: 1 });
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "its runs concluded are its own: another review's run still awaited stays awaited",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const id = yield* concludedFully();
        const other = yield* store.startReview(
          8 as PrNumber,
          HEAD,
          Option.none(),
          Option.none(),
          T0 + 2,
        );
        const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 2));
        expect(c.id).toBe(other.id);
        yield* store.attemptAwaited({ review: other.id, kind: "review", attempt: c.claim }, T0 + 2);
        expect(yield* store.postDone(id, 2, T0 + 9, true)).toBe(true);
        expect((yield* store.attemptsAwaiting(other.id)).length).toBe(1);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "a revival is of its own PR: another PR's stale review of the same head stays stale",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const other = yield* owed(8 as PrNumber, HEAD, ending("asks"));
        expect(yield* store.postDone(other, 1, T0 + 2, true)).toBe(true);
        // PR 7's review of the head stands: started again, it is not revived, nor is PR 8's.
        const mine = yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0 + 3);
        yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0 + 4);
        expect(yield* exec("SELECT number, status FROM reviews ORDER BY id")).toEqual([
          { number: 8, status: "stale" },
          { number: 7, status: "pending" },
        ]);
        expect(mine.status).toBe("pending");
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("a plain start revives nothing: no statement of it updates a review", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const texts: Array<string> = [];
      const traced = <A, E, R>(self: Effect.Effect<A, E, R>) =>
        Effect.provideService(self, Statement.CurrentTransformer, (st) =>
          Effect.sync(() => {
            texts.push(st.compile()[0]);
            return st;
          }),
        );
      yield* traced(store.startReview(PR, HEAD, Option.none(), Option.none(), T0));
      expect(texts.filter((t) => /UPDATE reviews/.test(t))).toEqual([]);
      // A revival is one: the review stale, started again.
      const c = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 1));
      expect(yield* store.staleReview(c.id, c.claim, T0 + 2)).toBe(true);
      yield* traced(store.startReview(PR, HEAD, Option.none(), Option.none(), T0 + 3));
      expect(texts.filter((t) => /UPDATE reviews/.test(t))).toHaveLength(1);
    }).pipe(Effect.provide(Stores)),
  );
});
