// Where a review is. Ported from `ReviewStatus` in `crates/core/src/review.rs`.
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Hold } from "./hold.ts";

/**
 * Where a review is, serialized as serde's `rename_all = "snake_case"` does:
 *
 * - `pending`: waiting for the agent.
 * - `asks`: waiting for a human's answers.
 * - `failed`: the agent could not review, or its review could not be kept: `error` says why. Its
 *   author may retry it, or a human reviews the PR on GitHub instead.
 * - `changes`: the agent sent findings back to the author, or a human asked for changes: it
 *   waits for a push.
 * - `stale`: the PR moved on before the review finished: a newer head has its own.
 */
export const ReviewStatus = Schema.Literals([
  "pending",
  "running",
  "asks",
  "failed",
  "approved",
  "changes",
  "stale",
]);
export type ReviewStatus = typeof ReviewStatus.Type;

export const asStr = (status: ReviewStatus): string => status;

export const parse = (s: string): Option.Option<ReviewStatus> =>
  Option.fromNullishOr(ReviewStatus.literals.find((status) => asStr(status) === s));

/**
 * Whether it waits for a human's review on GitHub: one that asks, or one the agent could not
 * make, which a human's approval or request for changes settles.
 */
export const waitsOnAHuman = (status: ReviewStatus): boolean =>
  status === "asks" || status === "failed";

/**
 * What the queue's first gate holds a PR for while its review is here, or `None` once the
 * review lets it on.
 */
export const hold = (status: ReviewStatus): Option.Option<Hold> => {
  switch (status) {
    case "approved":
      return Option.none();
    case "pending":
    case "running":
    case "stale":
      return Option.some({ kind: "reviewing" });
    case "asks":
      return Option.some({ kind: "review_asks" });
    case "failed":
      return Option.some({ kind: "review_failed" });
    case "changes":
      return Option.some({ kind: "review_changes" });
  }
};
