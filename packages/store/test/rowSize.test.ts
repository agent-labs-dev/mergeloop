// Every write counts the whole record it leaves: what it writes, and the text the row keeps.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { MAX_ROW_BYTES } from "../src/internal.ts";
import { QueueStore } from "../src/QueueStore.ts";
import { ReadCache } from "../src/ReadCache.ts";
import { RepoStore } from "../src/RepoStore.ts";
import { QUESTION_CAPS, QUESTIONS_MAX, type ReviewDone, ReviewStore } from "../src/ReviewStore.ts";
import { StoreError } from "../src/StoreError.ts";
import { exec, Stores, T0 } from "./support.ts";

const MiB = 1024 * 1024;
const text = (n: number) => "x".repeat(n);

/**
 * `write(n)` writes `n` bytes of text into a row that keeps other text. Finds the `n` that takes
 * the record to exactly `MAX_ROW_BYTES`: one byte more is refused as a `StoreError` of `table`
 * before it is written, and that `n` is written. Returns the bytes the row kept besides.
 */
const boundary = <R>(table: string, write: (n: number) => Effect.Effect<unknown, unknown, R>) =>
  Effect.gen(function* () {
    const over = yield* Effect.flip(write(MAX_ROW_BYTES));
    expect(over).toBeInstanceOf(StoreError);
    const e = over as StoreError;
    expect([e.table, e.cause]).toEqual([table, undefined]);
    const kept = (e.bytes ?? 0) - MAX_ROW_BYTES;
    const n = MAX_ROW_BYTES - kept;
    const past = (yield* Effect.flip(write(n + 1))) as StoreError;
    expect([past._tag, past.bytes]).toEqual(["StoreError", MAX_ROW_BYTES + 1]);
    yield* write(n);
    return kept;
  });

const done = (summary: string): ReviewDone => ({
  status: "failed",
  error: Option.none(),
  refused: false,
  ranOut: Option.none(),
  summary,
  findings: [],
  asked: [],
});

describe("a write's size", () => {
  it.effect("countsAStacksRecordWhole: one byte past the bound is refused, the row as it was", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      yield* q.writeStackRecord("j", 0, { version: 1, settled: false, record: "first" });
      let version = 1;
      // The record is JSON: a string of n - 2 characters is n bytes.
      yield* boundary("stack_records", (n) =>
        Effect.tap(
          q.writeStackRecord("j", version, {
            version: version + 1,
            settled: false,
            record: text(n - 2),
          }),
          (wrote) =>
            Effect.sync(() => {
              if (wrote) version += 1;
            }),
        ),
      );
      // The refusals wrote nothing; the write that fit did.
      expect(version).toBe(2);
      const now = Option.getOrThrow(yield* q.stackRecord("j")) as string;
      expect(now.length).toBeGreaterThan(MiB);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("countsTheValuesKeyWhenSavingAGithubValue", () =>
    Effect.gen(function* () {
      const cache = yield* ReadCache;
      const key = `checks:${text(MiB)}`;
      yield* cache.githubValue(key, T0);
      // The value is JSON: a string of n - 2 characters is n bytes.
      const kept = yield* boundary("gh_values", (n) =>
        cache.saveGithubValue(key, 0, text(n - 2), T0),
      );
      expect(kept).toBeGreaterThan(MiB);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("countsTheRowsTextWhenARunIsRetried", () =>
    Effect.gen(function* () {
      const reviews = yield* ReviewStore;
      const r = yield* reviews.startReview(7, "a", "main", Option.none(), Option.none(), T0);
      const { claim } = Option.getOrThrow(yield* reviews.claimReview(0, T0));
      yield* exec(
        "UPDATE reviews SET summary = ?, note = ? WHERE id = ?",
        text(3 * MiB),
        "n",
        r.id,
      );
      const kept = yield* boundary("reviews", (n) =>
        reviews.retryReview(r.id, claim, text(n), 0, T0),
      );
      expect(kept).toBeGreaterThan(3 * MiB);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("countsWhoAnsweredWhenARunFinishes", () =>
    Effect.gen(function* () {
      const reviews = yield* ReviewStore;
      const r = yield* reviews.startReview(7, "a", "main", Option.none(), Option.none(), T0);
      const { claim } = Option.getOrThrow(yield* reviews.claimReview(0, T0));
      yield* exec("UPDATE reviews SET answered_by = ? WHERE id = ?", text(2 * MiB), r.id);
      const kept = yield* boundary("reviews", (n) =>
        reviews.finishReview(r.id, claim, done(text(n)), T0),
      );
      expect(kept).toBeGreaterThan(2 * MiB);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("countsAPrepMarksHeadAndWhy", () =>
    Effect.gen(function* () {
      const q = yield* QueueStore;
      const kept = yield* boundary("prep_marks", (n) =>
        q.setPrepMark({
          pr: 1,
          kind: "unavailable",
          head: text(MiB),
          at: T0,
          why: Option.some(text(n)),
        }),
      );
      expect(kept).toBeGreaterThan(MiB);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("countsAMetaRowsKey", () =>
    Effect.gen(function* () {
      const store = yield* RepoStore;
      const kept = yield* boundary("meta", (n) => store.setMeta(text(MiB), text(n)));
      expect(kept).toBeGreaterThan(MiB);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("keepsAnAnswerAloneWhereAnErrorComesAfterIt", () =>
    Effect.gen(function* () {
      const reviews = yield* ReviewStore;
      const r = yield* reviews.startReview(7, "a", "main", Option.none(), Option.none(), T0);
      // A review that takes questions: one asking a human, its claim held.
      yield* exec("UPDATE reviews SET status = 'asks', claimed_at = ? WHERE id = ?", T0, r.id);
      const q = yield* reviews.addQuestion(r.id, "f1", "why?", "mona", T0);
      expect(yield* reviews.answerQuestion(r.id, 0, q.id, { answer: "because" }, T0)).toBe(true);
      // Answered, it takes no error, under a claim held or not: a row holds one or the other.
      yield* exec("UPDATE reviews SET claimed_at = ? WHERE id = ?", T0, r.id);
      expect(yield* reviews.answerQuestion(r.id, 0, q.id, { error: "late" }, T0)).toBe(false);
      const [row] = (yield* exec(
        "SELECT answer, error FROM review_questions WHERE review = ?",
        r.id,
      )) as ReadonlyArray<{ answer: string; error: string | null }>;
      expect([row?.answer, row?.error]).toEqual(["because", null]);
    }).pipe(Effect.provide(Stores)),
  );
});

describe("a review's questions", () => {
  it.effect("refuseEachPartPastItsCap", () =>
    Effect.gen(function* () {
      const reviews = yield* ReviewStore;
      const r = yield* reviews.startReview(7, "a", "main", Option.none(), Option.none(), T0);
      // A review that takes questions: one asking a human.
      yield* exec("UPDATE reviews SET status = 'asks' WHERE id = ?", r.id);
      const add = (finding: string, question: string, by: string) =>
        reviews.addQuestion(r.id, finding, question, by, T0);
      // Each at its cap is taken; one byte more is refused before anything is written.
      const q = yield* add(
        text(QUESTION_CAPS.finding),
        text(QUESTION_CAPS.question),
        text(QUESTION_CAPS.askedBy),
      );
      for (const refused of [
        // Effects of different successes: only the failure is read.
        add(text(QUESTION_CAPS.finding + 1), "q", "b"),
        add("f", text(QUESTION_CAPS.question + 1), "b"),
        add("f", "q", text(QUESTION_CAPS.askedBy + 1)),
        reviews.answerQuestion(r.id, 0, q.id, { answer: text(QUESTION_CAPS.answer + 1) }, T0),
        reviews.answerQuestion(r.id, 0, q.id, { error: text(QUESTION_CAPS.error + 1) }, T0),
      ] as ReadonlyArray<Effect.Effect<unknown, StoreError>>) {
        expect((yield* Effect.flip(refused))._tag).toBe("StoreError");
      }
      // Multi-byte text counts its bytes.
      expect(
        (yield* Effect.flip(add("f", "é".repeat(QUESTION_CAPS.question / 2 + 1), "b")))._tag,
      ).toBe("StoreError");
      // Under a claim held, the answer at its cap is taken.
      yield* exec("UPDATE reviews SET claimed_at = ? WHERE id = ?", T0, r.id);
      expect(
        yield* reviews.answerQuestion(r.id, 0, q.id, { answer: text(QUESTION_CAPS.answer) }, T0),
      ).toBe(true);
      const read = Option.getOrThrow(yield* reviews.review(r.id));
      expect(read.questions.length).toBe(1);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("atEveryCapReadBackAsOneValueWithinTheLimit", () =>
    Effect.gen(function* () {
      const reviews = yield* ReviewStore;
      const r = yield* reviews.startReview(7, "a", "main", Option.none(), Option.none(), T0);
      // A review that takes questions: one asking a human.
      yield* exec("UPDATE reviews SET status = 'asks' WHERE id = ?", r.id);
      // Control characters: JSON writes each as 6 bytes, the most any byte becomes. A question
      // holds an answer or an error, never both: the larger, the answer at its cap, is the worst.
      const worst = (n: number) => "\u0001".repeat(n);
      expect(QUESTION_CAPS.answer).toBeGreaterThan(QUESTION_CAPS.error);
      for (let i = 0; i < QUESTIONS_MAX; i++) {
        const q = yield* reviews.addQuestion(
          r.id,
          worst(QUESTION_CAPS.finding),
          worst(QUESTION_CAPS.question),
          worst(QUESTION_CAPS.askedBy),
          T0,
        );
        // Under a claim held, as a take answers one.
        yield* exec("UPDATE reviews SET claimed_at = ? WHERE id = ?", T0, r.id);
        expect(
          yield* reviews.answerQuestion(r.id, 0, q.id, { answer: worst(QUESTION_CAPS.answer) }, T0),
        ).toBe(true);
      }
      const more = yield* Effect.flip(reviews.addQuestion(r.id, "f", "q", "b", T0));
      expect(more.message).toContain(`at most ${QUESTIONS_MAX} questions`);
      const read = Option.getOrThrow(yield* reviews.review(r.id));
      expect(read.questions.length).toBe(QUESTIONS_MAX);
      expect(Option.getOrThrow(read.questions[99]?.answer ?? Option.none())).toBe(
        worst(QUESTION_CAPS.answer),
      );
      // node:sqlite has no 8 MiB value limit: measure the value the read aggregates.
      const [size] = (yield* exec(
        `SELECT length(json_group_array(json_object('position', position, 'id', id,
           'finding', finding, 'question', question, 'asked_by', asked_by,
           'answer', answer, 'error', error))) AS n
         FROM review_questions WHERE review = ?`,
        r.id,
      )) as ReadonlyArray<{ n: number }>;
      expect(size?.n).toBeLessThan(MAX_ROW_BYTES);
    }).pipe(Effect.provide(Stores)),
  );
});
