// A delivery of a review's attempt, taken by the store (`attemptDelivered`): matched by its
// attempt's record, concluded in the same transaction as what it does to the review, and nothing
// written where no such attempt is awaited. Each test ends with the review's row, the attempt's
// row and what the take answered.

import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { RepoStore } from "../src/RepoStore.ts";
import { type DeliveryEnd, type ReviewDone, ReviewStore } from "../src/ReviewStore.ts";
import { finishReviewSaying } from "../src/reviewEnd.ts";
import { exec, Stores, T0 } from "./support.ts";

const LEASE = 600_000;
const PR = 7 as PrNumber;
const HEAD = "h".repeat(40);
const CONCLUDE: DeliveryEnd = { kind: "conclude" };
const STALE: DeliveryEnd = { kind: "stale" };
const RETRY: DeliveryEnd = { kind: "retry", error: "502", after: 60_000, below: 3 };
const at = (review: number, attempt: number) => ({ review, kind: "review", attempt }) as const;

/** A review of `HEAD`, claimed, its attempt recorded as awaited: its id and claim. */
const sent = Effect.gen(function* () {
  const store = yield* ReviewStore;
  yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
  const r = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
  expect(yield* store.attemptAwaited(at(r.id, r.claim), T0)).toBe(true);
  return r;
});

/** The review's row, as a test reads it. */
const reviewRow = (id: number) =>
  Effect.map(
    exec(
      "SELECT status, claim, attempts, error, retry_at, claimed_at FROM reviews WHERE id = ?",
      id,
    ),
    (rows) => rows[0] as Record<string, unknown> | undefined,
  );

/** The review's attempts' rows, by attempt. */
const attemptRows = (id: number) =>
  Effect.map(
    exec(
      "SELECT attempt, concluded_at, delivery, conclusion_due FROM review_attempts WHERE review = ? ORDER BY attempt",
      id,
    ),
    (rows) => rows as ReadonlyArray<Record<string, unknown>>,
  );

describe("a review's delivery, taken by its attempt's record", () => {
  it.effect("hands a run's end to the conclusion: concluded, kept, due, and claimed by none", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      expect(yield* store.attemptDelivered(at(r.id, 1), HEAD, '{"end":1}', CONCLUDE, T0 + 5)).toBe(
        "due",
      );
      // The review's row as it was; the attempt concluded, its delivery kept, its end due.
      expect(yield* reviewRow(r.id)).toEqual({
        status: "running",
        claim: 1,
        attempts: 0,
        error: null,
        retry_at: null,
        claimed_at: T0,
      });
      expect(yield* attemptRows(r.id)).toEqual([
        { attempt: 1, concluded_at: T0 + 5, delivery: '{"end":1}', conclusion_due: 1 },
      ]);
      expect(yield* store.deliveryDue(r.id)).toEqual(
        Option.some({ attempt: 1, delivery: '{"end":1}', concludedAt: T0 + 5 }),
      );
      // Its lease long out, no worker takes it, and no attempt of it holds.
      expect(yield* store.claimReview(LEASE, T0 + 10 * LEASE)).toEqual(Option.none());
      expect(yield* store.attemptHolds(at(r.id, 1))).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "takes an earlier attempt's delivery under a newer claim, which then holds nothing",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const r = yield* sent;
        // Claimed again past its lease: claim 2, its start attached to attempt 1's run.
        const again = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + LEASE));
        expect(again.claim).toBe(2);
        expect(
          yield* store.attemptDelivered(at(r.id, 1), HEAD, "{}", CONCLUDE, T0 + LEASE + 1),
        ).toBe("due");
        // A start of attempt 2 after it records nothing: the end is the conclusion's.
        expect(yield* store.attemptAwaited(at(r.id, 2), T0 + LEASE + 2)).toBe(false);
        expect(yield* attemptRows(r.id)).toEqual([
          { attempt: 1, concluded_at: T0 + LEASE + 1, delivery: "{}", conclusion_due: 1 },
        ]);
        expect((yield* reviewRow(r.id))?.claim).toBe(2);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("drops the review for its newer head, and runs it again for an error outside it", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      expect(yield* store.attemptDelivered(at(r.id, 1), HEAD, "{}", STALE, T0 + 5)).toBe("stale");
      expect(yield* reviewRow(r.id)).toMatchObject({ status: "stale", claimed_at: null });
      expect(yield* exec("SELECT updated_at FROM reviews WHERE id = ?", r.id)).toEqual([
        { updated_at: T0 + 5 },
      ]);
      expect(yield* attemptRows(r.id)).toEqual([
        { attempt: 1, concluded_at: T0 + 5, delivery: "{}", conclusion_due: 0 },
      ]);
      // Another head's review, its run failed outside the PR: pending a minute on, an attempt spent.
      const other = "o".repeat(40);
      yield* store.startReview(PR, other, "main", Option.none(), Option.none(), T0 + 6);
      const o = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + 6));
      yield* store.attemptAwaited(at(o.id, 1), T0 + 6);
      expect(yield* store.attemptDelivered(at(o.id, 1), other, "{}", RETRY, T0 + 7)).toBe(
        "retried",
      );
      expect(yield* reviewRow(o.id)).toEqual({
        status: "pending",
        claim: 1,
        attempts: 1,
        error: "502",
        retry_at: T0 + 7 + 60_000,
        claimed_at: null,
      });
      expect(yield* attemptRows(o.id)).toEqual([
        { attempt: 1, concluded_at: T0 + 7, delivery: "{}", conclusion_due: 0 },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("hands a failure past its attempts to the conclusion, not to a retry", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      // Its last attempt: one more would reach `below`.
      yield* exec("UPDATE reviews SET attempts = 2 WHERE id = ?", r.id);
      expect(yield* store.attemptDelivered(at(r.id, 1), HEAD, "{}", RETRY, T0 + 5)).toBe("due");
      expect(yield* reviewRow(r.id)).toMatchObject({ status: "running", attempts: 2, error: null });
      expect((yield* attemptRows(r.id))[0]).toMatchObject({ conclusion_due: 1 });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("takes a delivery while its review waits, pending, and none claims it after", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      // The start was not yet: the claim given back, pending a minute on.
      expect(yield* store.waitReview(r.id, r.claim, 60_000, T0 + 1)).toBe(true);
      expect(yield* store.attemptDelivered(at(r.id, 1), HEAD, "{}", CONCLUDE, T0 + 2)).toBe("due");
      expect(yield* reviewRow(r.id)).toMatchObject({ status: "pending", claimed_at: null });
      expect(yield* store.claimReview(LEASE, T0 + 10 * 60_000)).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("changes nothing of a review that ended, nor of another head's, yet concludes", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      yield* store.attemptAwaited(at(r.id, 1), T0);
      // Of another head than the review's: concluded, the review as it was.
      expect(yield* store.attemptDelivered(at(r.id, 1), "x".repeat(40), "{}", STALE, T0 + 1)).toBe(
        "unchanged",
      );
      expect(yield* reviewRow(r.id)).toMatchObject({ status: "running", claim: 1 });
      // Ended failed meanwhile: a later attempt's delivery concludes it, and leaves the review be.
      const again = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + LEASE));
      yield* store.attemptAwaited(at(r.id, again.claim), T0 + LEASE);
      yield* store.finishReview(
        r.id,
        again.claim,
        {
          status: "failed",
          error: Option.some("it failed"),
          refused: false,
          ranOut: Option.none(),
          summary: "",
          findings: [],
          asked: [],
        },
        T0 + LEASE + 1,
      );
      for (const end of [CONCLUDE, STALE, RETRY])
        yield* exec(
          "UPDATE review_attempts SET concluded_at = NULL, delivery = NULL WHERE attempt = 2",
        ).pipe(
          Effect.andThen(store.attemptDelivered(at(r.id, 2), HEAD, "{}", end, T0 + LEASE + 2)),
          Effect.tap((taken) => Effect.sync(() => expect(taken).toBe("unchanged"))),
        );
      expect(yield* reviewRow(r.id)).toMatchObject({ status: "failed", error: "it failed" });
      expect(yield* attemptRows(r.id)).toEqual([
        { attempt: 1, concluded_at: T0 + 1, delivery: "{}", conclusion_due: 0 },
        { attempt: 2, concluded_at: T0 + LEASE + 2, delivery: "{}", conclusion_due: 0 },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("writes nothing for an attempt not awaited: never recorded, or forgotten", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      expect(yield* store.attemptDelivered(at(r.id, 5), HEAD, "{}", STALE, T0 + 1)).toBe(
        "not awaited",
      );
      expect(yield* store.attemptForgotten(at(r.id, 1), r.claim)).toBe(true);
      expect(yield* store.attemptDelivered(at(r.id, 1), HEAD, "{}", STALE, T0 + 2)).toBe(
        "not awaited",
      );
      expect(yield* reviewRow(r.id)).toMatchObject({ status: "running", claim: 1, attempts: 0 });
      expect(yield* attemptRows(r.id)).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("taken twice, as a cut before the ack replays it, writes once", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      expect(yield* store.attemptDelivered(at(r.id, 1), HEAD, '{"n":1}', RETRY, T0 + 5)).toBe(
        "retried",
      );
      // Replayed, as another end even: nothing more written, the first kept.
      expect(yield* store.attemptDelivered(at(r.id, 1), HEAD, '{"n":2}', CONCLUDE, T0 + 9)).toBe(
        "replayed",
      );
      expect(yield* reviewRow(r.id)).toMatchObject({ status: "pending", attempts: 1 });
      expect(yield* attemptRows(r.id)).toEqual([
        { attempt: 1, concluded_at: T0 + 5, delivery: '{"n":1}', conclusion_due: 0 },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("against a newer attempt's start, in either order, leaves one end", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      // The delivery first: attempt 2's start records nothing, and the end due is attempt 1's.
      const r = yield* sent;
      Option.getOrThrow(yield* store.claimReview(LEASE, T0 + LEASE));
      yield* store.attemptDelivered(at(r.id, 1), HEAD, "{}", CONCLUDE, T0 + LEASE + 1);
      expect(yield* store.attemptAwaited(at(r.id, 2), T0 + LEASE + 2)).toBe(false);
      // The start first: attempt 2 recorded, then attempt 1 delivered takes the end; attempt 2's
      // own delivery after it concludes it and changes nothing.
      const other = "o".repeat(40);
      yield* store.startReview(8 as PrNumber, other, "main", Option.none(), Option.none(), T0);
      const o = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      yield* store.attemptAwaited(at(o.id, 1), T0);
      const again = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + LEASE));
      expect(again.id).toBe(o.id);
      expect(yield* store.attemptAwaited(at(o.id, 2), T0 + LEASE)).toBe(true);
      expect(
        yield* store.attemptDelivered(at(o.id, 1), other, "{}", CONCLUDE, T0 + LEASE + 1),
      ).toBe("due");
      expect(yield* store.attemptDelivered(at(o.id, 2), other, "{}", STALE, T0 + LEASE + 2)).toBe(
        "unchanged",
      );
      expect(yield* reviewRow(o.id)).toMatchObject({ status: "running", claim: 2 });
      expect((yield* attemptRows(o.id)).map((a) => [a.attempt, a.conclusion_due])).toEqual([
        [1, 1],
        [2, 0],
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuses a delivery past the row's bound, writing nothing", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      const big = JSON.stringify("x".repeat(9 * 1024 * 1024));
      const exit = yield* Effect.exit(store.attemptDelivered(at(r.id, 1), HEAD, big, STALE, T0));
      expect(exit._tag).toBe("Failure");
      expect(yield* reviewRow(r.id)).toMatchObject({ status: "running" });
      expect((yield* attemptRows(r.id))[0]).toMatchObject({ concluded_at: null, delivery: null });
    }).pipe(Effect.provide(Stores)),
  );
});

/** A failed end, as a worker writes one. */
const FAILED: ReviewDone = {
  status: "failed",
  error: Option.some("it failed"),
  refused: false,
  ranOut: Option.none(),
  summary: "",
  findings: [],
  asked: [],
};

/** Past a row's bound on its own. */
const HUGE = "x".repeat(9 * 1024 * 1024);

describe("a review's stale, by the worker that holds it", () => {
  it.effect("answers whether it dropped the review: true under its claim, false past it", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      expect(yield* store.staleReview(r.id, r.claim + 1, T0 + 1)).toBe(false);
      expect((yield* reviewRow(r.id))?.status).toBe("running");
      expect(yield* store.staleReview(r.id, r.claim, T0 + 1)).toBe(true);
      expect((yield* reviewRow(r.id))?.status).toBe("stale");
    }).pipe(Effect.provide(Stores)),
  );
});

describe("a review whose end a delivery handed to the conclusion", () => {
  it.effect("is ended, retried, let wait or dropped by no worker's door, and said by none", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const repo = yield* RepoStore;
      const r = yield* sent;
      yield* store.attemptDelivered(at(r.id, 1), HEAD, "{}", CONCLUDE, T0 + 1);
      // The worker that still holds the claim: every door answers that it wrote nothing.
      const said = { pr: PR, kind: "review-failed", message: "it failed", key: `review:${r.id}` };
      expect(yield* finishReviewSaying(store, repo)(r.id, r.claim, FAILED, T0 + 2, said)).toBe(
        false,
      );
      expect(yield* store.finishReview(r.id, r.claim, FAILED, T0 + 2)).toBe(false);
      expect(yield* store.retryReview(r.id, r.claim, "502", 60_000, T0 + 2)).toBe(false);
      expect(yield* store.waitReview(r.id, r.claim, 60_000, T0 + 2)).toBe(false);
      expect(yield* store.staleReview(r.id, r.claim, T0 + 2)).toBe(false);
      expect(yield* reviewRow(r.id)).toEqual({
        status: "running",
        claim: 1,
        attempts: 0,
        error: null,
        retry_at: null,
        claimed_at: T0,
      });
      expect(yield* repo.events(Option.some(PR), 10)).toEqual([]);
      // Nor does an author's retry, nor a start of its head, change it.
      expect(yield* store.retryAuthorReview(r.id, HEAD, "main", 5, T0 + 3)).toBe(false);
      expect(
        (yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0 + 3)).id,
      ).toBe(r.id);
      expect((yield* reviewRow(r.id))?.status).toBe("running");
      // A restart's release lets the claim go; the end stays due, for the conclusion to find.
      expect(yield* store.releaseReviews(T0 + 4)).toBe(1);
      expect(yield* reviewRow(r.id)).toMatchObject({ status: "pending", claim: 2 });
      expect(Option.getOrThrow(yield* store.deliveryDue(r.id)).attempt).toBe(1);
      expect(yield* store.claimReview(LEASE, T0 + 10 * LEASE)).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("has one end due, which SQLite keeps: a second delivery changes nothing", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      Option.getOrThrow(yield* store.claimReview(LEASE, T0 + LEASE));
      expect(yield* store.attemptAwaited(at(r.id, 2), T0 + LEASE)).toBe(true);
      expect(yield* store.attemptDelivered(at(r.id, 1), HEAD, "{}", CONCLUDE, T0 + LEASE)).toBe(
        "due",
      );
      expect(yield* store.attemptDelivered(at(r.id, 2), HEAD, "{}", CONCLUDE, T0 + LEASE)).toBe(
        "unchanged",
      );
      // A second end due, written by hand, is refused by the index.
      const second = yield* Effect.exit(
        exec("UPDATE review_attempts SET conclusion_due = 1 WHERE attempt = 2"),
      );
      expect(second._tag).toBe("Failure");
      expect((yield* attemptRows(r.id)).map((a) => a.conclusion_due)).toEqual([1, 0]);
    }).pipe(Effect.provide(Stores)),
  );
});

describe("a delivery's bounds", () => {
  it.effect(
    "are checked only where it writes: an answer that writes nothing is never refused",
    () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const r = yield* sent;
        const big = JSON.stringify(HUGE);
        // Not awaited, whatever its size.
        expect(yield* store.attemptDelivered(at(r.id, 9), HEAD, big, CONCLUDE, T0 + 1)).toBe(
          "not awaited",
        );
        // Its last try: due, the error not written, so not measured.
        yield* exec("UPDATE reviews SET attempts = 2 WHERE id = ?", r.id);
        const last: DeliveryEnd = { ...RETRY, error: HUGE };
        expect(yield* store.attemptDelivered(at(r.id, 1), HEAD, "{}", last, T0 + 2)).toBe("due");
        // Replayed, whatever its size.
        expect(yield* store.attemptDelivered(at(r.id, 1), HEAD, big, CONCLUDE, T0 + 3)).toBe(
          "replayed",
        );
        // A review that ended: its error not written, so not measured.
        const other = "o".repeat(40);
        yield* store.startReview(8 as PrNumber, other, "main", Option.none(), Option.none(), T0);
        const o = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
        yield* store.attemptAwaited(at(o.id, 1), T0);
        yield* store.finishReview(o.id, o.claim, FAILED, T0 + 1);
        expect(yield* store.attemptDelivered(at(o.id, 1), other, "{}", last, T0 + 4)).toBe(
          "unchanged",
        );
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuse a retry's error past the row's bound where it would be written", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      const exit = yield* Effect.exit(
        store.attemptDelivered(at(r.id, 1), HEAD, "{}", { ...RETRY, error: HUGE }, T0 + 1),
      );
      expect(exit._tag).toBe("Failure");
      expect(yield* reviewRow(r.id)).toMatchObject({ status: "running", error: null });
      expect((yield* attemptRows(r.id))[0]).toMatchObject({ concluded_at: null });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("measure a retry's error with the row it joins: fitting alone, not together", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      // A row near its bound already: the error fits on its own, not added to it.
      const half = "s".repeat(5 * 1024 * 1024);
      yield* exec("UPDATE reviews SET summary = ? WHERE id = ?", half, r.id);
      const error = "e".repeat(4 * 1024 * 1024);
      const exit = yield* Effect.exit(
        store.attemptDelivered(at(r.id, 1), HEAD, "{}", { ...RETRY, error }, T0 + 1),
      );
      expect(exit._tag).toBe("Failure");
      expect(yield* reviewRow(r.id)).toMatchObject({ status: "running", error: null });
      expect((yield* attemptRows(r.id))[0]).toMatchObject({ concluded_at: null });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuse a time, a wait or a ceiling that is none", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      for (const end of [
        { ...RETRY, after: -1 },
        { ...RETRY, below: 0 },
        { ...RETRY, below: 1.5 },
      ] as const) {
        const exit = yield* Effect.exit(store.attemptDelivered(at(r.id, 1), HEAD, "{}", end, T0));
        expect(exit._tag, JSON.stringify(end)).toBe("Failure");
      }
      // A delivery at a time that is none.
      expect(
        (yield* Effect.exit(store.attemptDelivered(at(r.id, 1), HEAD, "{}", STALE, -1)))._tag,
      ).toBe("Failure");
      expect((yield* Effect.exit(store.deliveryDue(-1)))._tag).toBe("Failure");
      expect((yield* attemptRows(r.id))[0]).toMatchObject({ concluded_at: null });
    }).pipe(Effect.provide(Stores)),
  );
});

describe("a delivery, beside the review's other rows", () => {
  it.effect("is never an answer's attempt of the same number", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
      // An answer's attempt 1 recorded; no review attempt 1.
      yield* exec(
        "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at) VALUES (?, 'answer', 'q1', 1, ?)",
        r.id,
        T0,
      );
      expect(yield* store.attemptDelivered(at(r.id, 1), HEAD, "{}", STALE, T0 + 1)).toBe(
        "not awaited",
      );
      expect(yield* attemptRows(r.id)).toEqual([
        { attempt: 1, concluded_at: null, delivery: null, conclusion_due: 0 },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("is concluded no earlier than it was recorded, the clocks apart", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      expect(yield* store.attemptDelivered(at(r.id, 1), HEAD, "{}", CONCLUDE, T0 - 5)).toBe("due");
      expect((yield* attemptRows(r.id))[0]).toMatchObject({ concluded_at: T0 });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("retries its own review alone, and reads only its own review's end due", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const r = yield* sent;
      const other = "o".repeat(40);
      yield* store.startReview(PR, other, "main", Option.none(), Option.none(), T0);
      const o = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      yield* store.attemptAwaited(at(o.id, 1), T0);
      expect(yield* store.attemptDelivered(at(o.id, 1), other, "{}", RETRY, T0 + 1)).toBe(
        "retried",
      );
      // The other review is as it was, and has no end due though this one does after.
      expect(yield* reviewRow(r.id)).toEqual({
        status: "running",
        claim: 1,
        attempts: 0,
        error: null,
        retry_at: null,
        claimed_at: T0,
      });
      yield* store.startReview(PR, "p".repeat(40), "main", Option.none(), Option.none(), T0);
      const p = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
      yield* store.attemptAwaited(at(p.id, 1), T0);
      yield* store.attemptDelivered(at(p.id, 1), "p".repeat(40), "{}", CONCLUDE, T0 + 2);
      expect(yield* store.deliveryDue(r.id)).toEqual(Option.none());
      expect(Option.isSome(yield* store.deliveryDue(p.id))).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );
});
