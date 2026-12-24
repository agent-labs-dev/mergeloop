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

/** A review of PR `pr` that sent back `findings`: its id. */
const review = (pr = PR, findings = ["f1", "f2"]) =>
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
      findings: findings.map(judged),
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
});
