// A review ended by its worker and its end said on the PR's activity, in one transaction of the
// repo's store, where the review's rows and the queue's events both are: neither is written
// without the other, so a review never ends unsaid, nor is said without ending.

import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import type { RepoStore } from "./RepoStore.ts";
import type { ReviewDone, ReviewStore } from "./ReviewStore.ts";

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
