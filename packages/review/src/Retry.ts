// A PR author's retry of a failed review: the review's own write, as every write of its tables is
// (`retry_agent_review` of `crates/web/src/review.rs`, through `ReviewStore.retryAuthorReview`).
import type { PrNumber } from "@mergeloop/core";
import { ReviewStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/**
 * Runs PR `pr`'s review of exactly `head` again for its author, unless it ran `max` times or is
 * not a failed review of that head: whether it will run. The caller has checked who asks.
 */
export const retryForAuthor = (pr: PrNumber, head: string, max: number) =>
  Effect.gen(function* () {
    const reviews = yield* ReviewStore;
    const review = yield* reviews.reviewAtHead(pr, head);
    if (Option.isNone(review)) return false;
    const now = yield* Clock.currentTimeMillis;
    return yield* reviews.retryAuthorReview(review.value.id, head, max, now);
  });
