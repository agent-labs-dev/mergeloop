// The review worker's record of the runs it sends (`Attempts.ts`), over a real `ReviewStore` on
// SQLite, as the review's requester reads and writes it: recorded under the review's claim, a
// claim that is over failing the record; awaited no more as a never-begun start's count goes; the
// same run's earlier attempts listed, an answer's apart from the review's; one forgotten under the
// claim of the start that settles it.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { type AttemptNamed, reviewAttemptsOf } from "../src/Attempts.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const T0 = 1_000_000;
const LEASE = 600_000;

describe("the review worker's record of the runs it sends", () => {
  it.effect(
    "records a run's attempt under its claim, and a claim that is over records nothing",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const attempts = reviewAttemptsOf(store);
        const r = yield* store.startReview(7 as PrNumber, "h", Option.none(), Option.none(), T0);
        const held = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
        const one: AttemptNamed = { kind: "review", pr: 7, review: r.id, attempt: held.claim };
        yield* attempts.awaited(one, "r/7/1/1");
        expect(yield* attempts.isAwaited(one)).toBe(true);
        // Its claim over, a later attempt's record fails: nothing is sent for it.
        const two: AttemptNamed = { ...one, attempt: held.claim + 1 };
        expect((yield* Effect.exit(attempts.awaited(two, "r/7/1/2")))._tag).toBe("Failure");
        expect(yield* attempts.isAwaited(two)).toBe(false);
        // A start that never began: awaited no more.
        yield* attempts.awaited(one, undefined);
        expect(yield* attempts.isAwaited(one)).toBe(false);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "lists the same run's earlier attempts, oldest first, and forgets one under the start that settles it",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const attempts = reviewAttemptsOf(store);
        const r = yield* store.startReview(7 as PrNumber, "h", Option.none(), Option.none(), T0);
        const first = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
        const one: AttemptNamed = { kind: "review", pr: 7, review: r.id, attempt: first.claim };
        yield* attempts.awaited(one, "r/7/1/1");
        const q = yield* store.addQuestion(r.id, "f1", "why?", "mona", T0);
        const answer: AttemptNamed = {
          kind: "answer",
          pr: 7,
          review: r.id,
          question: q.id,
          attempt: 1,
        };
        yield* attempts.awaited(answer, "a/7/1/q1/1");
        // Claimed again past its lease: attempt 2.
        const second = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + LEASE));
        const two: AttemptNamed = { ...one, attempt: second.claim };
        yield* attempts.awaited(two, "r/7/1/2");
        // The review's own earlier attempt; the answer's run is not the review's.
        expect(yield* attempts.awaiting(two)).toEqual([one]);
        expect(yield* attempts.awaiting({ ...answer, attempt: 2 })).toEqual([answer]);
        // Forgotten only under the claim of the start that settles it.
        yield* attempts.forgotten(one, { ...two, attempt: first.claim });
        expect(yield* attempts.isAwaited(one)).toBe(true);
        yield* attempts.forgotten(one, two);
        expect([yield* attempts.isAwaited(one), yield* attempts.awaiting(two)]).toEqual([
          false,
          [],
        ]);
      }).pipe(Effect.provide(stores)),
  );
});
