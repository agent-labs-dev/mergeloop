// The keys of the lines a review's end and its post say on the PR's activity: built here alone,
// so the line an end says is the one a post owed for that end reads how long it has been owed
// from. The PR's events keep one line by key.
import type { EndSaid, ReviewRecord } from "@mergeloop/store";

/**
 * The key of the line review `review`'s end `end` says, written in the end's own commit
 * (`concludeSaying`, `finishReviewSaying`) and by nothing else.
 */
export const endKey = (review: number, end: number) => `review:${review}:end:${end}`;

/**
 * The key of a post's line: its own prefix, the review, the end, and, for a post owed again after
 * a drop, its round. Round 0, a post owed once, keeps the key it always had.
 */
export const postKey = (review: number, end: number, round = 0) =>
  round === 0
    ? `review-post:${review}:end:${end}`
    : `review-post:${review}:end:${end}:round:${round}`;

/**
 * The key of the line an author's retry of a given-up post says: its own prefix, so it never
 * shares a key with a line of the post itself, the review, the end, and the round it owed.
 */
export const postRetryKey = (review: number, end: number, round: number) =>
  `review-post-retry:${review}:end:${end}:round:${round}`;

/** The key of the line an answer to question `question` of review `review` says on withdrawing. */
export const withdrewKey = (review: number, question: string) =>
  `review-withdrew:${review}:${question}`;

/** The key of the line said once an answer's reply is sent, dropped or given up. */
export const answerKey = (review: number, question: string) =>
  `review-answer:${review}:${question}`;

/** What review `r`'s next end says, `[kind, message]`, under that end's key (`r.ends + 1`). */
export const endSaid = (r: ReviewRecord, [kind, message]: readonly [string, string]): EndSaid => ({
  pr: r.number,
  kind,
  message,
  key: endKey(r.id, r.ends + 1),
});
