// A delivery of a review's attempt, taken by the store (`attemptDelivered`): matched by its
// attempt's record, concluded in the same transaction as what it does to the review, and nothing
// written where no such attempt is awaited. Each test ends with the review's row, the attempt's
// row and what the take answered.

import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type DeliveryEnd, ReviewStore } from "../src/ReviewStore.ts";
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
  yield* store.startReview(PR, HEAD, Option.none(), Option.none(), T0);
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
      expect(yield* attemptRows(r.id)).toEqual([
        { attempt: 1, concluded_at: T0 + 5, delivery: "{}", conclusion_due: 0 },
      ]);
      // Another head's review, its run failed outside the PR: pending a minute on, an attempt spent.
      const other = "o".repeat(40);
      yield* store.startReview(PR, other, Option.none(), Option.none(), T0 + 6);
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
      yield* store.startReview(PR, other, Option.none(), Option.none(), T0);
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
