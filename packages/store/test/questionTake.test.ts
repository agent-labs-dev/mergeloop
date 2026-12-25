// What the store keeps of a question's take: when an open question is due, its claim given back
// and taken again, its answer with why there is none, and the day's count a take is held to.
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, Review } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ReviewStore } from "../src/ReviewStore.ts";
import { exec, Stores, T0 } from "./support.ts";

const LEASE = 45 * 60_000;
const LIMITS = { perFinding: 3, perReview: 10, perDay: 50 };

const judged = (id: string) =>
  Schema.decodeUnknownSync(Review.Judged)({
    id,
    kind: "other",
    title: `title ${id}`,
    confidence: 90,
    lean: "change",
    finding: "f",
    sent_back: true,
    asked: false,
    threaded: true,
    bar: 50,
  });

/** A review of `pr` that sent back f1 and f2, its post sent, asked about f1: its id. */
const asked = (pr = 7 as PrNumber) =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    yield* store.startReview(pr, `h${pr}`, "main", Option.none(), Option.none(), T0);
    const c = Option.getOrThrow(yield* store.claimReview(0, T0 + 1));
    const done = {
      status: "changes" as const,
      error: Option.none(),
      refused: false,
      ranOut: Option.none(),
      summary: "s",
      findings: [judged("f1"), judged("f2")],
      asked: [],
    };
    yield* store.concludeReview(
      c.id,
      { kind: "claim", claim: c.claim },
      { kind: "done", done, settles: [] },
      T0 + 2,
    );
    yield* exec("UPDATE reviews SET post_due = 0 WHERE id = ?", c.id);
    yield* store.askQuestion(c.id, "f1", "@ml why?", "ann", T0 + 3, LIMITS);
    return c.id;
  });

describe("a question's take, as the store keeps it", () => {
  it.effect("isDueAtOnceOpenUnclaimedAtItsLeaseClaimedAndAtItsWaitGivenBack", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      expect(yield* store.dueAt(LEASE)).toEqual(Option.none());
      expect((yield* store.owedDue).questionOpen).toBe(false);
      const id = yield* asked();
      expect(yield* store.dueAt(LEASE)).toEqual(Option.some(0));
      expect(yield* store.workDueAt(LEASE, 0, T0 + 10)).toEqual(Option.some(0));
      expect((yield* store.owedDue).questionOpen).toBe(true);
      const [r] = Option.getOrThrow(yield* store.claimQuestion(LEASE, T0 + 10));
      expect(yield* store.dueAt(LEASE)).toEqual(Option.some(T0 + 10 + LEASE));
      expect(yield* store.releaseQuestion(id, r.claim, 60_000, T0 + 20)).toBe(true);
      expect(yield* store.dueAt(LEASE)).toEqual(Option.some(T0 + 20 + 60_000));
      // Answered, or answered with why there is none: nothing open, nothing due.
      const [again] = Option.getOrThrow(yield* store.claimQuestion(LEASE, T0 + 20 + 60_000));
      yield* store.answerQuestion(id, again.claim, "q1", { answer: "because" }, T0 + 90_000);
      expect(yield* store.dueAt(LEASE)).toEqual(Option.none());
      expect((yield* store.owedDue).questionOpen).toBe(false);
      const other = yield* asked(8 as PrNumber);
      const [o] = Option.getOrThrow(yield* store.claimQuestion(LEASE, T0 + 90_001));
      yield* store.answerQuestion(other, o.claim, "q1", { error: "no" }, T0 + 90_002);
      expect(yield* store.dueAt(LEASE)).toEqual(Option.none());
      expect((yield* store.owedDue).questionOpen).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isTakenAgainOnlyOnceItsClaimsWaitHasRunOut", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* asked();
      const [r] = Option.getOrThrow(yield* store.claimQuestion(LEASE, T0 + 10));
      // Held: not taken again within its lease.
      expect(yield* store.claimQuestion(LEASE, T0 + 10 + LEASE - 1)).toEqual(Option.none());
      yield* store.releaseQuestion(id, r.claim, 60_000, T0 + 20);
      expect(yield* store.claimQuestion(LEASE, T0 + 20 + 59_999)).toEqual(Option.none());
      const [next] = Option.getOrThrow(yield* store.claimQuestion(LEASE, T0 + 20 + 60_000));
      expect(next.claim).toBe(r.claim + 1);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isGivenBackOnlyByTheClaimThatHoldsIt", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* asked();
      // Nothing claimed: nothing to give back.
      expect(yield* store.releaseQuestion(id, 0, 60_000, T0 + 5)).toBe(false);
      const [r] = Option.getOrThrow(yield* store.claimQuestion(LEASE, T0 + 10));
      expect(yield* store.releaseQuestion(id, r.claim - 1, 60_000, T0 + 20)).toBe(false);
      const [held] = (yield* exec(
        "SELECT claimed_at, retry_at FROM reviews WHERE id = ?",
        id,
      )) as Array<{
        claimed_at: number | null;
        retry_at: number | null;
      }>;
      expect(held).toEqual({ claimed_at: T0 + 10, retry_at: null });
      // Given back once: not again, though its claim is the same.
      expect(yield* store.releaseQuestion(id, r.claim, 60_000, T0 + 20)).toBe(true);
      expect(yield* store.releaseQuestion(id, r.claim, 60_000, T0 + 21)).toBe(false);
      // A wait, a time or an id that is no natural is refused.
      for (const [after, at, of] of [
        [-1, T0, id],
        [60_000, -1, id],
        [60_000, T0, -1],
      ] as const)
        expect(
          (yield* Effect.flip(store.releaseQuestion(of, r.claim, after, at))).message,
        ).toContain("must be an integer");
      expect((yield* Effect.flip(store.questionsToday(-1, id, "q1"))).message).toContain(
        "must be an integer",
      );
      expect((yield* Effect.flip(store.questionsToday(T0, -1, "q1"))).message).toContain(
        "must be an integer",
      );
      // Taken again once its wait is out, then approved: its claim is no question's.
      const [taken] = Option.getOrThrow(yield* store.claimQuestion(LEASE, T0 + 20 + 60_000));
      expect(taken.claim).toBe(r.claim + 1);
      yield* exec("UPDATE reviews SET status = 'approved' WHERE id = ?", id);
      expect(yield* store.releaseQuestion(id, r.claim + 1, 60_000, T0 + 90_000)).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("owesItsReplyOnlyWhereItsAnswerWithNoneSaysSo", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const one = yield* asked();
      const two = yield* asked(8 as PrNumber);
      const [a] = Option.getOrThrow(yield* store.claimQuestion(0, T0 + 10));
      expect(
        yield* store.answerQuestion(a.id, a.claim, "q1", { error: "why" }, T0 + 11, true),
      ).toBe(true);
      const [b] = Option.getOrThrow(yield* store.claimQuestion(0, T0 + 12));
      expect(yield* store.answerQuestion(b.id, b.claim, "q1", { error: "none" }, T0 + 13)).toBe(
        true,
      );
      expect([a.id, b.id]).toEqual([one, two]);
      expect((yield* store.owedDue).replies).toEqual([
        { review: one, question: "q1", withdrew: false, owedAt: T0 + 11 },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("countsTheDayForATakeAsAskingDoesButForTheQuestionItself", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const one = yield* asked();
      const two = yield* asked(8 as PrNumber);
      yield* exec(
        "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at) VALUES (?, 'answer', 'q9', 1, ?)",
        two,
        T0 + 4,
      );
      // A run and two questions to run; each take counts the other.
      expect(yield* store.questionsToday(T0 + 5, 0, "q1")).toBe(3);
      expect(yield* store.questionsToday(T0 + 5, one, "q1")).toBe(2);
      expect(yield* store.questionsToday(T0 + 5, two, "q1")).toBe(2);
      // Another review's question of the same id is not itself.
      expect(yield* store.questionsToday(T0 + 5, one, "q2")).toBe(3);
      expect(
        (yield* store.askQuestion(one, "f2", "@ml and?", "ann", T0 + 5, { ...LIMITS, perDay: 3 }))
          .kind,
      ).toBe("over");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("countsForATakeNeitherItsPendingEntryNorItsOwnRunsNotYetConcluded", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const one = yield* asked();
      const two = yield* asked(8 as PrNumber);
      const run = (review: number, question: string, attempt: number, concluded: number | null) =>
        exec(
          "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at, concluded_at) VALUES (?, 'answer', ?, ?, ?, ?)",
          review,
          question,
          attempt,
          T0 + 4,
          concluded,
        );
      // Its own run awaited: not counted against it; another's q1, awaited: counted.
      yield* run(one, "q1", 1, null);
      yield* run(two, "q1", 1, null);
      expect(yield* store.questionsToday(T0 + 5, one, "q1")).toBe(1);
      // Its own run concluded: that one counts.
      yield* run(one, "q1", 2, T0 + 5);
      expect(yield* store.questionsToday(T0 + 5, one, "q1")).toBe(2);
      // Asked of the day as a whole: every run counts, the questions with a run today not twice.
      expect(yield* store.questionsToday(T0 + 5, 0, "")).toBe(3);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isAnsweredOnlyUnderTheClaimHeldAndOnlyWhileItIsOpen", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* asked();
      const row = () =>
        exec(
          "SELECT answer, error, reply_due FROM review_questions WHERE review = ? AND id = 'q1'",
          id,
        );
      const [r] = Option.getOrThrow(yield* store.claimQuestion(LEASE, T0 + 10));
      // Its claim's number matching, but given back: nothing written.
      yield* exec("UPDATE reviews SET claimed_at = NULL WHERE id = ?", id);
      expect(yield* store.answerQuestion(id, r.claim, "q1", { error: "why" }, T0 + 11, true)).toBe(
        false,
      );
      expect(yield* row()).toEqual([{ answer: null, error: null, reply_due: 0 }]);
      // Held: answered once, its reply owed.
      yield* exec("UPDATE reviews SET claimed_at = ? WHERE id = ?", T0 + 12, id);
      expect(yield* store.answerQuestion(id, r.claim, "q1", { error: "why" }, T0 + 13, true)).toBe(
        true,
      );
      // Answered, with an error or an answer: never again, though the claim is held.
      for (const [question, answer] of [
        ["q1", { answer: "because" }],
        ["q1", { error: "again" }],
      ] as const) {
        yield* exec("UPDATE reviews SET claimed_at = ? WHERE id = ?", T0 + 14, id);
        expect(yield* store.answerQuestion(id, r.claim, question, answer, T0 + 15)).toBe(false);
      }
      expect(yield* row()).toEqual([{ answer: null, error: "why", reply_due: 1 }]);
      // One with an answer, as a delivery leaves it: no error beside it.
      const other = yield* asked(8 as PrNumber);
      const [o] = Option.getOrThrow(yield* store.claimQuestion(LEASE, T0 + 20));
      yield* exec("UPDATE review_questions SET answer = 'delivered' WHERE review = ?", other);
      expect(yield* store.answerQuestion(other, o.claim, "q1", { error: "no key" }, T0 + 21)).toBe(
        false,
      );
      expect(
        yield* exec("SELECT answer, error FROM review_questions WHERE review = ?", other),
      ).toEqual([{ answer: "delivered", error: null }]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("readsWhenAQuestionWasAskedAndRefusesOneNotKept", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* asked();
      expect(yield* store.questionAskedAt(id, "q1")).toBe(T0 + 3);
      expect((yield* Effect.flip(store.questionAskedAt(id, "q9"))).message).toBe(
        `no question q9 of review ${id}`,
      );
      expect((yield* Effect.flip(store.questionAskedAt(-1, "q1"))).message).toContain(
        "must be an integer",
      );
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("readsEachReviewsOwnQuestionAskedAtTheFirstOfItsId", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const one = yield* asked();
      const two = yield* asked(8 as PrNumber);
      yield* exec("UPDATE review_questions SET asked_at = ? WHERE review = ?", T0 + 50, two);
      expect([
        yield* store.questionAskedAt(one, "q1"),
        yield* store.questionAskedAt(two, "q1"),
      ]).toEqual([T0 + 3, T0 + 50]);
      // Two rows of one review by the same id: the first by position is the question, though it
      // was kept after the other.
      yield* exec(
        "INSERT INTO review_questions (review, position, id, finding, question, asked_by, asked_at) VALUES (?, 0, 'q1', 'f1', 'again', 'ann', ?)",
        one,
        T0 + 99,
      );
      expect(yield* store.questionAskedAt(one, "q1")).toBe(T0 + 99);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("saysOfEachReviewWhetherAReplyItsAnswerOwesIsUnsettled", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const owing = yield* asked();
      const none = yield* asked(8 as PrNumber);
      const [r] = Option.getOrThrow(yield* store.claimQuestion(0, T0 + 10));
      expect(r.id).toBe(owing);
      yield* store.answerQuestion(owing, r.claim, "q1", { error: "why" }, T0 + 11, true);
      const read = (id: number) => Effect.map(store.review(id), Option.getOrThrow);
      expect((yield* read(owing)).replyOwed).toBe(true);
      expect("replyOwed" in (yield* read(none))).toBe(false);
      const latest = yield* store.latestReviews([7 as PrNumber, 8 as PrNumber]);
      expect(latest.map((x) => [x.number, x.replyOwed ?? false])).toEqual([
        [7, true],
        [8, false],
      ]);
    }).pipe(Effect.provide(Stores)),
  );
});
