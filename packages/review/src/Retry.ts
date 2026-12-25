// A PR author's retry of a failed review, or of a review's given-up post: the review's own write,
// as every write of its tables is (`retry_agent_review` of `crates/web/src/review.rs`, through
// `ReviewStore.retryAuthorReview`; the post's, `ReviewStore.reowePostForAuthor`, the
// TypeScript's alone).
import type { PrNumber } from "@mergeloop/core";
import { type PostRetried, RepoStore, ReviewStore, reowePostSaying } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { postRetryKey } from "./Keys.ts";

/**
 * Runs PR `pr`'s review of exactly `head` again for its author, unless it ran `max` times or is
 * not a failed review of that head for `trunk`, the branch the PR merges into, or for any: whether
 * it will run. The caller has checked who asks.
 */
export const retryForAuthor = (pr: PrNumber, head: string, trunk: string, max: number) =>
  Effect.gen(function* () {
    const reviews = yield* ReviewStore;
    const review = yield* reviews.reviewAtHead(pr, head);
    if (Option.isNone(review)) return false;
    const now = yield* Clock.currentTimeMillis;
    return yield* reviews.retryAuthorReview(review.value.id, head, trunk, max, now);
  });

/**
 * Owes again PR `pr`'s given-up post of its review of exactly `head`, as its author asked, unless
 * its author's retries reached `max` or the review is no longer one whose post was given up, for
 * `trunk` or for any branch: the
 * post's columns and the retries' count alone, the review as it concluded, nothing run. Said once
 * on the PR's activity, in the same commit. The caller has checked who asks, and that the PR is
 * queued.
 */
export const retryPostForAuthor = (pr: PrNumber, head: string, trunk: string, max: number) =>
  Effect.gen(function* () {
    const reviews = yield* ReviewStore;
    const repo = yield* RepoStore;
    const review = yield* reviews.reviewAtHead(pr, head);
    if (Option.isNone(review)) return { kind: "changed" } as const satisfies PostRetried;
    const r = review.value;
    const now = yield* Clock.currentTimeMillis;
    return yield* reowePostSaying(reviews, repo)(r.id, head, trunk, max, now, (end, round) => ({
      pr,
      kind: "review-post-retried",
      message: `its author asked for the post of the review of \`${head.slice(0, 7)}\` again`,
      key: postRetryKey(r.id, end, round),
    }));
  });
