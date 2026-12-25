import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { MAX_ROW_BYTES } from "../src/internal.ts";
import { QUESTION_CAPS, ReviewStore } from "../src/ReviewStore.ts";
import { Stores, T0 } from "./support.ts";

// The two writes a review of the store's first PR found unguarded: a retry's error and a
// question's answer. Each is refused before it runs, with the table and the bytes.
describe("review text row limits", () => {
  it.effect("aRetryErrorPastTheRowLimitIsRefusedBeforeChangingTheClaim", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const review = yield* store.startReview(7, "head", "main", Option.none(), Option.none(), T0);
      const held = Option.getOrThrow(yield* store.claimReview(60_000, T0));
      const error = yield* store
        .retryReview(review.id, held.claim, "e".repeat(MAX_ROW_BYTES + 1), 1_000, T0)
        .pipe(Effect.match({ onFailure: (e) => e, onSuccess: () => undefined }));
      expect(error).toMatchObject({ _tag: "StoreError", table: "reviews" });
      expect(error?.bytes).toBeGreaterThan(MAX_ROW_BYTES);
      expect(Option.getOrThrow(yield* store.review(review.id)).status).toBe("running");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("anAttemptPastTheRowLimitIsRefusedAndNothingIsRecorded", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const review = yield* store.startReview(7, "head", "main", Option.none(), Option.none(), T0);
      const q = yield* store.addQuestion(review.id, "f1", "why?", "mona", T0);
      const error = yield* store
        .attemptAwaited(
          {
            review: review.id,
            kind: "answer",
            question: `${q.id}${"q".repeat(MAX_ROW_BYTES)}`,
            attempt: 1,
          },
          T0,
        )
        .pipe(Effect.match({ onFailure: (e) => e, onSuccess: () => undefined }));
      expect(error).toMatchObject({ _tag: "StoreError", table: "review_attempts" });
      expect(yield* store.attemptsAwaiting(review.id)).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("aQuestionPastItsCapIsRefusedWhenItIsAsked", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const review = yield* store.startReview(7, "head", "main", Option.none(), Option.none(), T0);
      const error = yield* store
        .addQuestion(review.id, "f1", "q".repeat(QUESTION_CAPS.question + 1), "mona", T0)
        .pipe(Effect.match({ onFailure: (e) => e, onSuccess: () => undefined }));
      expect(error).toMatchObject({ _tag: "StoreError", bytes: QUESTION_CAPS.question + 1 });
      expect(Option.getOrThrow(yield* store.review(review.id)).questions).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("anAnswerPastItsCapIsRefusedAndTheQuestionStaysUnanswered", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const review = yield* store.startReview(7, "head", "main", Option.none(), Option.none(), T0);
      const q = yield* store.addQuestion(review.id, "f1", "why?", "mona", T0);
      const error = yield* store
        .answerQuestion(
          review.id,
          review.claim,
          q.id,
          { answer: "a".repeat(QUESTION_CAPS.answer + 1) },
          T0,
        )
        .pipe(Effect.match({ onFailure: (e) => e, onSuccess: () => undefined }));
      expect(error).toMatchObject({ _tag: "StoreError", bytes: QUESTION_CAPS.answer + 1 });
      expect(Option.getOrThrow(yield* store.review(review.id)).questions[0]?.answer).toEqual(
        Option.none(),
      );
    }).pipe(Effect.provide(Stores)),
  );
});
