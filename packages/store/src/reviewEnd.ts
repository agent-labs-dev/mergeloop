// A review ended by its worker and its end said on the PR's activity, in one transaction of the
// repo's store, where the review's rows and the queue's events both are: neither is written
// without the other, so a review never ends unsaid, nor is said without ending.

import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import type { RepoStore } from "./RepoStore.ts";
import type { ConcludeBy, ConcludeEnd, ReviewDone, ReviewStore } from "./ReviewStore.ts";

/** What the PR's activity says of a review's end: its kind, its message, and its key. */
export interface EndSaid {
  readonly pr: PrNumber;
  readonly kind: string;
  readonly message: string;
  /** What keeps it once, however often the commit is replayed. */
  readonly key: string;
}

/**
 * Ends review `id` under `claim` with `done` and, in the same commit, records `said`, if any:
 * whether it ended it. A review no longer under that claim, or no longer running, ends nothing and
 * says nothing.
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
 * conclusion did not take writes nothing and says nothing.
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
 * The post owed for review `id`'s end under `claim` settled (`postDone`) and, in the same
 * commit, `said`, if any, recorded where it was owed: as when a post is given up for good, the
 * PR's activity saying why. Whether it was owed.
 */
export const postDoneSaying =
  (
    reviews: Pick<ReviewStore["Service"], "postDone">,
    repo: Pick<RepoStore["Service"], "transaction" | "record">,
  ) =>
  (id: number, claim: number, now: number, said: EndSaid | undefined) =>
    repo.transaction(
      Effect.gen(function* () {
        if (!(yield* reviews.postDone(id, claim, now))) return false;
        if (said !== undefined) yield* repo.record(said.pr, said.kind, said.message, now, said.key);
        return true;
      }),
    );
