// A review ended by its worker and its end said on the PR's activity, in one transaction of the
// repo's store, where the review's rows and the queue's events both are: neither is written
// without the other, so a review never ends unsaid, nor is said without ending.

import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import type { RepoStore } from "./RepoStore.ts";
import type { ConcludeBy, ConcludeEnd, PostEnded, ReviewDone, ReviewStore } from "./ReviewStore.ts";

/** What the PR's activity says of a review's end: its kind, its message, and its key. */
export interface EndSaid {
  readonly pr: PrNumber;
  readonly kind: string;
  readonly message: string;
  /**
   * What keeps it once, however often the commit is replayed: the PR's events keep one line by
   * key. The caller builds it from the review, the end's count (`ends` as the end makes it, one
   * past the record's; a post's, as `postsDue` lists it), never the claim, and a prefix that
   * differs between an end's line and a post's: so a line is never dropped for another's.
   */
  readonly key: string;
}

/**
 * Ends review `id` under `claim` with `done` and, in the same commit, records `said`, if any:
 * whether it ended it. A review no longer under that claim, or no longer running, ends nothing and
 * says nothing. `said`'s key names this end by its count (`EndSaid.key`).
 */
export const finishReviewSaying =
  (
    reviews: Pick<ReviewStore["Service"], "finishReview">,
    repo: Pick<RepoStore["Service"], "transaction" | "record">,
  ) =>
  (id: number, claim: number, done: ReviewDone, now: number, said: EndSaid | undefined) =>
    repo.transaction(
      Effect.gen(function* () {
        if (!(yield* reviews.finishReview(id, claim, done, now))) return false;
        if (said !== undefined) yield* repo.record(said.pr, said.kind, said.message, now, said.key);
        return true;
      }),
    );

/**
 * Concludes review `id` (`concludeReview`) and, in the same commit, records `said`, if any, where
 * it ended it: whether it concluded it. A review dropped as stale says nothing; one the
 * conclusion did not take writes nothing and says nothing. `said`'s key names this end by its
 * count (`EndSaid.key`).
 */
export const concludeSaying =
  (
    reviews: Pick<ReviewStore["Service"], "concludeReview">,
    repo: Pick<RepoStore["Service"], "transaction" | "record">,
  ) =>
  (id: number, by: ConcludeBy, end: ConcludeEnd, now: number, said: EndSaid | undefined) =>
    repo.transaction(
      Effect.gen(function* () {
        if (!(yield* reviews.concludeReview(id, by, end, now))) return false;
        if (end.kind === "done" && said !== undefined)
          yield* repo.record(said.pr, said.kind, said.message, now, said.key);
        return true;
      }),
    );

/**
 * The post owed for review `id`'s end `end` settled (`postDone`) and, in the same commit,
 * `said`, if any, recorded where it was owed: as when a post is given up for good, the PR's
 * activity saying why. Whether it was owed. `said`'s key names the end by its count, with a
 * prefix of its own (`EndSaid.key`), so it never drops the end's line, nor the end's it.
 */
export const postDoneSaying =
  (
    reviews: Pick<ReviewStore["Service"], "postDone">,
    repo: Pick<RepoStore["Service"], "transaction" | "record">,
  ) =>
  (id: number, end: number, now: number, said: EndSaid | undefined, ended?: PostEnded) =>
    repo.transaction(
      Effect.gen(function* () {
        if (!(yield* reviews.postDone(id, end, now, ended))) return false;
        if (said !== undefined) yield* repo.record(said.pr, said.kind, said.message, now, said.key);
        return true;
      }),
    );

/**
 * Question `question`'s reply settled (`questionReplyDone`): sent, dropped or given up, and, in the
 * same commit, `said`, if any, recorded on the PR's activity. Whether it was owed.
 */
export const questionReplyDoneSaying =
  (
    reviews: Pick<ReviewStore["Service"], "questionReplyDone">,
    repo: Pick<RepoStore["Service"], "transaction" | "record">,
  ) =>
  (review: number, question: string, now: number, said: EndSaid | undefined) =>
    repo.transaction(
      Effect.gen(function* () {
        if (!(yield* reviews.questionReplyDone(review, question))) return false;
        if (said !== undefined) yield* repo.record(said.pr, said.kind, said.message, now, said.key);
        return true;
      }),
    );

/**
 * Review `id`'s given-up post owed again as its author asked (`reowePostForAuthor`) and, in the
 * same commit, `said` of the round it was owed again for, recorded where it was: the PR's activity
 * saying why the post goes out late. Its key is `said`'s, its own prefix, never a post line's.
 */
export const reowePostSaying =
  (
    reviews: Pick<ReviewStore["Service"], "reowePostForAuthor">,
    repo: Pick<RepoStore["Service"], "transaction" | "record">,
  ) =>
  (
    id: number,
    head: string,
    trunk: string,
    maxAttempts: number,
    now: number,
    said: (end: number, round: number) => EndSaid,
  ) =>
    repo.transaction(
      Effect.gen(function* () {
        const retried = yield* reviews.reowePostForAuthor(id, head, trunk, maxAttempts, now);
        if (retried.kind === "done") {
          const s = said(retried.end, retried.round);
          yield* repo.record(s.pr, s.kind, s.message, now, s.key);
        }
        return retried;
      }),
    );
