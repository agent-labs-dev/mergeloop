// A person's question for the agent, kept by the store: its text cut to the cap, an exact repeat
// kept once, and its limits counted from the rows the store keeps.
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, Review } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { QUESTION_CAPS, QUESTIONS_MAX, ReviewStore } from "../src/ReviewStore.ts";
import { exec, Stores, T0 } from "./support.ts";

const PR = 7 as PrNumber;
const DAY = 86_400_000;
const LIMITS = { perFinding: 3, perReview: 10, perDay: 50 };
const bytes = (s: string) => new TextEncoder().encode(s).length;

const judged = (id: string, asked = false) =>
  Schema.decodeUnknownSync(Review.Judged)({
    id,
    kind: "other",
    title: `title ${id}`,
    confidence: 90,
    lean: "change",
    finding: "f",
    sent_back: !asked,
    asked,
    threaded: true,
    bar: 50,
  });

/**
 * A review of PR `pr` that sent back `findings`, or asks about them, or approved the PR at
 * `head`: its id.
 */
const review = (
  pr = PR,
  findings = ["f1", "f2"],
  status: "changes" | "asks" | "approved" = "changes",
  head = `h${pr}`,
) =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    yield* store.startReview(pr, head, "main", Option.none(), Option.none(), T0);
    const c = Option.getOrThrow(yield* store.claimReview(0, T0 + 1));
    const done = {
      status,
      error: Option.none(),
      refused: false,
      ranOut: Option.none(),
      summary: "s",
      findings: findings.map((f) => judged(f, status === "asks")),
      asked: [],
    };
    yield* store.concludeReview(
      c.id,
      { kind: "claim", claim: c.claim },
      { kind: "done", done, settles: [] },
      T0 + 2,
    );
    return c.id;
  });

const rows = (id: number) =>
  exec(
    "SELECT finding, question, asked_by FROM review_questions WHERE review = ? ORDER BY position",
    id,
  );

describe("a question asked", () => {
  it.effect("isKeptItsTextCutToTheCapOnAWholeCodePoint", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* review();
      const long = `@ml ${"é".repeat(QUESTION_CAPS.question)}`;
      const asked = yield* store.askQuestion(id, "f1", long, "ann", T0 + 10, LIMITS);
      expect(asked.kind).toBe("asked");
      const [kept] = (yield* rows(id)) as Array<{ question: string }>;
      expect(bytes(kept?.question ?? "")).toBeLessThanOrEqual(QUESTION_CAPS.question);
      expect(kept?.question.endsWith("…")).toBe(true);
      // The same text again cuts the same: a repeat.
      expect((yield* store.askQuestion(id, "f1", `${long}more`, "ann", T0 + 11, LIMITS)).kind).toBe(
        "repeat",
      );
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isKeptOnceByThePersonWhoAskedItAnotherPersonsAsked", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* review();
      // Two wakes hearing the same question at once: one row.
      const both = yield* Effect.all(
        [
          store.askQuestion(id, "f1", "@ml why?", "ann", T0 + 10, LIMITS),
          store.askQuestion(id, "f1", "@ml why?", "ann", T0 + 10, LIMITS),
        ],
        { concurrency: "unbounded" },
      );
      expect(both.map((a) => a.kind).sort()).toEqual(["asked", "repeat"]);
      expect((yield* store.askQuestion(id, "f1", "@ml why?", "bo", T0 + 12, LIMITS)).kind).toBe(
        "asked",
      );
      expect((yield* store.askQuestion(id, "f2", "@ml why?", "ann", T0 + 13, LIMITS)).kind).toBe(
        "asked",
      );
      expect(yield* rows(id)).toEqual([
        { finding: "f1", question: "@ml why?", asked_by: "ann" },
        { finding: "f1", question: "@ml why?", asked_by: "bo" },
        { finding: "f2", question: "@ml why?", asked_by: "ann" },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isOverItsLimitsCountedFromTheRowsKept", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* review();
      const limits = { perFinding: 2, perReview: 3, perDay: 50 };
      const ask = (finding: string, text: string) =>
        Effect.map(store.askQuestion(id, finding, text, "ann", T0 + 10, limits), (a) =>
          a.kind === "over" ? `over ${a.limit}` : a.kind,
        );
      expect(yield* ask("f1", "a")).toBe("asked");
      expect(yield* ask("f1", "b")).toBe("asked");
      expect(yield* ask("f1", "c")).toBe("over finding");
      expect(yield* ask("f2", "a")).toBe("asked");
      expect(yield* ask("f2", "b")).toBe("over review");
      // A repeat is a repeat, whatever the limits say.
      expect(yield* ask("f1", "a")).toBe("repeat");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isOverTheDaysLimitOfRunsBegunTodayAndQuestionsNotYetAnswered", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const one = yield* review(7);
      const two = yield* review(8);
      const limits = { perFinding: 3, perReview: 10, perDay: 3 };
      const now = T0 + DAY + 10;
      const day = Math.floor(now / DAY) * DAY;
      // A run begun yesterday counts for nothing today; one begun today counts.
      for (const [attempt, at] of [
        [1, day - 1],
        [2, day],
      ] as const)
        yield* exec(
          "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at) VALUES (?, 'answer', 'q0', ?, ?)",
          two,
          attempt,
          at,
        );
      // A review's own run begun today is no answer run.
      yield* exec(
        "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at) VALUES (?, 'review', '', 1, ?)",
        one,
        day,
      );
      expect((yield* store.askQuestion(one, "f1", "a", "ann", now, limits)).kind).toBe("asked");
      // An answered question is pending no more.
      yield* exec("UPDATE review_questions SET answer = 'x'");
      expect((yield* store.askQuestion(one, "f1", "b", "ann", now, limits)).kind).toBe("asked");
      expect((yield* store.askQuestion(two, "f1", "c", "ann", now, limits)).kind).toBe("asked");
      expect(yield* store.askQuestion(two, "f2", "d", "ann", now, limits)).toEqual({
        kind: "over",
        limit: "day",
      });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isRefusedPastTheMostQuestionsAReviewKeeps", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* review();
      const limits = { perFinding: 1_000, perReview: 1_000, perDay: 1_000 };
      for (let i = 0; i < QUESTIONS_MAX; i++)
        expect((yield* store.askQuestion(id, "f1", `q ${i}`, "ann", T0 + 10, limits)).kind).toBe(
          "asked",
        );
      const past = yield* Effect.flip(
        store.askQuestion(id, "f1", "one more", "ann", T0 + 10, limits),
      );
      expect(past.message).toContain(`at most ${QUESTIONS_MAX} questions`);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isNotCountedOnALaterDayOnceItsReviewIsApproved", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const one = yield* review(7, ["f1"], "asks");
      const two = yield* review(8, ["f1"]);
      const limits = { perFinding: 3, perReview: 10, perDay: 1 };
      expect((yield* store.askQuestion(one, "f1", "@ml why?", "ann", T0 + 10, limits)).kind).toBe(
        "asked",
      );
      const answer = { call: "fine" } as const;
      const approve = {
        answers: new Map([["f1", answer]]),
        by: "bo",
        note: "",
        status: "approved",
      } as const;
      expect(yield* store.answerReview(one, approve, T0 + 20)).toBe(true);
      // Its question can become no run: no day counts it.
      const later = T0 + 30 * DAY;
      expect((yield* store.askQuestion(two, "f1", "@ml why?", "ann", later, limits)).kind).toBe(
        "asked",
      );
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isNotCountedOnceANewerReviewOfItsPrReplacesItsOwn", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const old = yield* review(7, ["f1"]);
      const limits = { perFinding: 3, perReview: 10, perDay: 1 };
      expect((yield* store.askQuestion(old, "f1", "@ml why?", "ann", T0 + 10, limits)).kind).toBe(
        "asked",
      );
      yield* review(7, [], "approved", "h7-next");
      const other = yield* review(8, ["f1"]);
      expect(
        (yield* store.askQuestion(other, "f1", "@ml why?", "ann", T0 + 10 * DAY, limits)).kind,
      ).toBe("asked");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isCountedOnceWhileItsAnswerRunIsUnderWay", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* review(7, ["f1", "f2", "f3"]);
      const limits = { perFinding: 3, perReview: 10, perDay: 2 };
      const now = T0 + DAY + 100;
      expect((yield* store.askQuestion(id, "f1", "@ml one?", "ann", now, limits)).kind).toBe(
        "asked",
      );
      const [claimed, q] = Option.getOrThrow(yield* store.claimQuestion(0, now + 1));
      yield* store.attemptAwaited(
        { review: claimed.id, kind: "answer", question: q.id, attempt: claimed.claim },
        now + 2,
      );
      // The run counts, its question not again: one of two.
      expect((yield* store.askQuestion(id, "f2", "@ml two?", "ann", now + 3, limits)).kind).toBe(
        "asked",
      );
      // The run and the question pending: two of two.
      expect(yield* store.askQuestion(id, "f3", "@ml three?", "ann", now + 4, limits)).toEqual({
        kind: "over",
        limit: "day",
      });
      // The next day, a run begun the day before counts as its question, still unanswered.
      expect(yield* store.askQuestion(id, "f3", "@ml three?", "ann", now + DAY, limits)).toEqual({
        kind: "over",
        limit: "day",
      });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isNotCountedOnceItsAnswerHasFailed", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* review();
      const limits = { perFinding: 3, perReview: 10, perDay: 1 };
      expect((yield* store.askQuestion(id, "f1", "a", "ann", T0 + 10, limits)).kind).toBe("asked");
      yield* exec("UPDATE review_questions SET error = 'x'");
      expect((yield* store.askQuestion(id, "f2", "b", "ann", T0 + 10, limits)).kind).toBe("asked");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isKeptByNoneOnceItsFindingOrReviewTakesNoQuestion", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* review(7, ["f1", "f2", "f3"]);
      const ask = (on: number, finding: string) =>
        Effect.map(
          store.askQuestion(on, finding, "@ml why?", "ann", T0 + 10, LIMITS),
          (a) => a.kind,
        );
      // Withdrawn since its caller read it: no question about it.
      yield* store.withdrawFinding(id, "f1", "wrong", T0 + 5);
      expect(yield* ask(id, "f1")).toBe("closed");
      // No finding of the review.
      expect(yield* ask(id, "f9")).toBe("closed");
      expect(yield* ask(id, "f2")).toBe("asked");
      // A newer review of the PR: the older takes none.
      yield* review(7, ["f2"], "changes", "h7-next");
      expect(yield* ask(id, "f3")).toBe("closed");
      expect(yield* rows(id)).toEqual([{ finding: "f2", question: "@ml why?", asked_by: "ann" }]);
      // Approved since: it takes none.
      const asks = yield* review(8, ["f1"], "asks");
      const fine = { call: "fine" } as const;
      const approve = {
        answers: new Map([["f1", fine]]),
        by: "bo",
        note: "",
        status: "approved",
      } as const;
      yield* store.answerReview(asks, approve, T0 + 5);
      expect(yield* ask(asks, "f1")).toBe("closed");
      // Approved on the PR, its finding answered by no one: it takes none either.
      const whole = yield* review(9, ["f1"], "asks");
      const none = { answers: new Map(), by: "bo", note: "", status: "approved" } as const;
      yield* store.answerReview(whole, none, T0 + 5);
      expect(yield* ask(whole, "f1")).toBe("closed");
      // No review at all.
      expect(
        (yield* Effect.flip(store.askQuestion(999, "f1", "a", "ann", T0, LIMITS))).message,
      ).toBe("no review 999");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isRefusedForAFindingIdOrLoginPastItsCapOrLimitsThatAreNoNaturals", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* review();
      const refused = (finding: string, by: string, limits = LIMITS) =>
        Effect.map(
          Effect.flip(store.askQuestion(id, finding, "a", by, T0 + 10, limits)),
          (e) => e.message,
        );
      expect(yield* refused("f".repeat(QUESTION_CAPS.finding + 1), "ann")).toContain("finding id");
      expect(yield* refused("f1", "a".repeat(QUESTION_CAPS.askedBy + 1))).toContain("login");
      for (const limits of [
        { ...LIMITS, perFinding: -1 },
        { ...LIMITS, perReview: 1.5 },
        { ...LIMITS, perDay: Number.NaN },
      ])
        expect(yield* refused("f1", "ann", limits)).toContain("must be an integer");
      expect(yield* rows(id)).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isCountedWhilePendingOnAReviewThatAsks", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const asks = yield* review(7, ["f1"], "asks");
      const other = yield* review(8, ["f1"]);
      const limits = { perFinding: 3, perReview: 10, perDay: 1 };
      expect((yield* store.askQuestion(asks, "f1", "a", "ann", T0 + 10, limits)).kind).toBe(
        "asked",
      );
      expect(yield* store.askQuestion(other, "f1", "b", "ann", T0 + 10, limits)).toEqual({
        kind: "over",
        limit: "day",
      });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isNotCountedOnAReviewItsPrsLatestThatNoLongerAsks", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const limits = { perFinding: 3, perReview: 10, perDay: 1 };
      for (const [pr, status] of [
        [7, "failed"],
        [8, "stale"],
      ] as const) {
        const id = yield* review(pr, ["f1"]);
        expect((yield* store.askQuestion(id, "f1", "a", "ann", T0 + 10, limits)).kind).toBe(
          "asked",
        );
        // A stale review owes no post: it is reviewed again.
        yield* exec(
          "UPDATE reviews SET status = ?, post_due = CASE WHEN ? = 'stale' THEN 0 ELSE post_due END WHERE id = ?",
          status,
          status,
          id,
        );
      }
      const other = yield* review(9, ["f1"]);
      expect((yield* store.askQuestion(other, "f1", "b", "ann", T0 + 10, limits)).kind).toBe(
        "asked",
      );
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isCountedPendingWhereOnlyAnotherReviewsQuestionOfItsIdHasARunToday", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const one = yield* review(7, ["f1"]);
      const two = yield* review(8, ["f1", "f2"]);
      const limits = { perFinding: 3, perReview: 10, perDay: 2 };
      const now = T0 + DAY + 100;
      // Each review's first question is its q1.
      expect((yield* store.askQuestion(one, "f1", "a", "ann", now, limits)).kind).toBe("asked");
      expect((yield* store.askQuestion(two, "f1", "b", "ann", now, limits)).kind).toBe("asked");
      yield* exec("UPDATE review_questions SET answer = 'x' WHERE review = ?", one);
      yield* exec(
        "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at) VALUES (?, 'answer', 'q1', 1, ?)",
        one,
        now,
      );
      // The run today, and the other review's q1, still pending: two of two.
      expect(yield* store.askQuestion(two, "f2", "c", "ann", now, limits)).toEqual({
        kind: "over",
        limit: "day",
      });
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isCountedOnceWhoseRunBeganAtUtcMidnight", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* review(7, ["f1", "f2"]);
      const limits = { perFinding: 3, perReview: 10, perDay: 2 };
      const day = Math.floor((T0 + DAY) / DAY) * DAY;
      expect((yield* store.askQuestion(id, "f1", "a", "ann", day, limits)).kind).toBe("asked");
      yield* exec(
        "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at) VALUES (?, 'answer', 'q1', 1, ?)",
        id,
        day,
      );
      // Its run and it are one: one of two.
      expect((yield* store.askQuestion(id, "f2", "b", "ann", day + 5, limits)).kind).toBe("asked");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("isClosedNotARepeatAskedAgainOnceItsFindingOrReviewTakesNone", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* review(7, ["f1", "f2"]);
      const ask = (finding: string) =>
        Effect.map(
          store.askQuestion(id, finding, "@ml why?", "ann", T0 + 10, LIMITS),
          (a) => a.kind,
        );
      expect([yield* ask("f1"), yield* ask("f2")]).toEqual(["asked", "asked"]);
      yield* store.withdrawFinding(id, "f1", "wrong", T0 + 11);
      expect(yield* ask("f1")).toBe("closed");
      yield* review(7, ["f2"], "changes", "h7-next");
      expect(yield* ask("f2")).toBe("closed");
    }).pipe(Effect.provide(Stores)),
  );
});
