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
import { AttemptClaimOver, type AttemptNamed, reviewAttemptsOf } from "../src/Attempts.ts";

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
        const r = yield* store.startReview(
          7 as PrNumber,
          "h",
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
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
    "lists the same run's earlier attempts, lower ones only, and forgets one only under the start that settles it",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const attempts = reviewAttemptsOf(store);
        const r = yield* store.startReview(
          7 as PrNumber,
          "h",
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        const first = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
        const one: AttemptNamed = { kind: "review", pr: 7, review: r.id, attempt: first.claim };
        yield* attempts.awaited(one, "r/7/1/1");
        // Claimed again past its lease: attempt 2, recorded too.
        const second = Option.getOrThrow(yield* store.claimReview(LEASE, T0 + LEASE));
        const two: AttemptNamed = { ...one, attempt: second.claim };
        yield* attempts.awaited(two, "r/7/1/2");
        // Earlier means lower: attempt 2's earlier is attempt 1; attempt 1 has none.
        expect(yield* attempts.awaiting(two)).toEqual([one]);
        expect(yield* attempts.awaiting(one)).toEqual([]);
        // Under a claim that is over, forgetting fails as the claim's end, and it stays.
        const over = yield* Effect.flip(attempts.forgotten(one, { ...two, attempt: first.claim }));
        expect(over).toBeInstanceOf(AttemptClaimOver);
        expect((over as AttemptClaimOver).reason).toContain("could not forget");
        expect(yield* attempts.isAwaited(one)).toBe(true);
        yield* attempts.forgotten(one, two);
        expect([yield* attempts.isAwaited(one), yield* attempts.awaiting(two)]).toEqual([
          false,
          [],
        ]);
        // Attempt 2's own start never began: awaited no more, under its own claim.
        yield* attempts.awaited(two, undefined);
        expect(yield* attempts.isAwaited(two)).toBe(false);
        expect([yield* attempts.holds(two), yield* attempts.holds(one)]).toEqual([true, false]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "keeps one question's attempts apart from another's, and an answer's fence says so",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const attempts = reviewAttemptsOf(store);
        const r = yield* store.startReview(
          7 as PrNumber,
          "h",
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        const held = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
        yield* store.finishReview(
          r.id,
          held.claim,
          {
            status: "asks",
            error: Option.none(),
            refused: false,
            ranOut: Option.none(),
            summary: "",
            findings: [],
            asked: ["mona"],
          },
          T0,
        );
        const q1 = yield* store.addQuestion(r.id, "f1", "why?", "mona", T0);
        const q2 = yield* store.addQuestion(r.id, "f1", "and this?", "mona", T0);
        const [taken] = Option.getOrThrow(yield* store.claimQuestion(LEASE, T0 + 1));
        const of = (question: string, attempt: number): AttemptNamed => ({
          kind: "answer",
          pr: 7,
          review: r.id,
          question,
          attempt,
        });
        // Both under the claim the question's take gave, each its own run.
        yield* attempts.awaited(of(q1.id, taken.claim), "a/7/1/q1/1");
        yield* attempts.awaited(of(q2.id, taken.claim), "a/7/1/q2/1");
        // A later attempt of q2 sees q2's alone.
        expect(yield* attempts.awaiting(of(q2.id, taken.claim + 1))).toEqual([
          of(q2.id, taken.claim),
        ]);
        // An answer's attempt under a claim that is over fails, saying it is the answer's.
        const e = yield* Effect.flip(attempts.awaited(of(q1.id, taken.claim + 1), "a/7/1/q1/2"));
        expect(e).toBeInstanceOf(AttemptClaimOver);
        expect((e as AttemptClaimOver).reason).toContain("the answer");
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "concludes an attempt the runner gave up telling: awaited no more, listed no more",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const attempts = reviewAttemptsOf(store);
        const r = yield* store.startReview(
          7 as PrNumber,
          "h",
          "main",
          Option.none(),
          Option.none(),
          T0,
        );
        const held = Option.getOrThrow(yield* store.claimReview(LEASE, T0));
        const one: AttemptNamed = { kind: "review", pr: 7, review: r.id, attempt: held.claim };
        yield* attempts.awaited(one, "r/7/1/1");
        yield* attempts.concluded(one);
        expect(yield* attempts.isAwaited(one)).toBe(false);
        expect(yield* attempts.awaiting({ ...one, attempt: held.claim + 1 })).toEqual([]);
        // Concluded, not forgotten: its record stays, so a late delivery of it is a replay.
        expect(
          yield* store.attemptDelivered(
            { review: r.id, kind: "review", attempt: held.claim },
            "h",
            "{}",
            { kind: "stale" },
            T0 + 1,
          ),
        ).toBe("replayed");
      }).pipe(Effect.provide(stores)),
  );
});
