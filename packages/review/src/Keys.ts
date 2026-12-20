// The keys of the lines a review's end and its post say on the PR's activity: built here alone,
// so the line an end says is the one a post owed for that end reads how long it has been owed
// from. The PR's events keep one line by key.
import type { EndSaid, ReviewRecord } from "@mergeloop/store";

/**
 * The key of the line review `review`'s end `end` says, written in the end's own commit
 * (`concludeSaying`, `finishReviewSaying`) and by nothing else.
 */
export const endKey = (review: number, end: number) => `review:${review}:end:${end}`;

/** The key of a post's line: its own prefix, the review, the end. */
export const postKey = (review: number, end: number) => `review-post:${review}:end:${end}`;

/** What review `r`'s next end says, `[kind, message]`, under that end's key (`r.ends + 1`). */
export const endSaid = (r: ReviewRecord, [kind, message]: readonly [string, string]): EndSaid => ({
  pr: r.number,
  kind,
  message,
  key: endKey(r.id, r.ends + 1),
});
