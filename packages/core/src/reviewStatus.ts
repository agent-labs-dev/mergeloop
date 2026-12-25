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

/** What of a review its hold is read from, wherever the hold is reached. */
export interface Standing {
  readonly status: ReviewStatus;
  /** How its post ended where it did not go out: absent where it went out, or is owed. */
  readonly postEnded?: "dropped" | "given_up";
  readonly answeredBy: Option.Option<string>;
  readonly refused: boolean;
  readonly ranOut: Option.Option<unknown>;
  /** Made for another branch than its PR merges into now: it holds the PR as that, whatever it says. */
  readonly retargeted?: { readonly reviewed_for: string; readonly trunk: string };
}

/**
 * Whether a review made for the branch `r.trunk` answers for a PR merging into `trunk`: made for
 * it, or before the branch was kept (`None`), which answers for any. A review is of a PR on the
 * branch it merges into: one made for another does not answer for it.
 */
export const answersFor = (r: { readonly trunk: Option.Option<string> }, trunk: string): boolean =>
  Option.getOrElse(r.trunk, () => trunk) === trunk;

/**
 * Review `r`, at its PR's head, as it stands for the PR merging into `trunk`: made for another
 * branch and not stale, it holds as that (`retargeted`), whatever its status says.
 */
export const onBranch = (
  r: { readonly status: ReviewStatus; readonly trunk: Option.Option<string> },
  trunk: string,
): Standing =>
  Option.match(
    Option.filter(r.trunk, (madeFor) => madeFor !== trunk && r.status !== "stale"),
    {
      onNone: () => standing(r.status),
      onSome: (madeFor) => ({
        ...standing(r.status),
        retargeted: { reviewed_for: madeFor, trunk },
      }),
    },
  );

/** A review of `status` alone: one nothing more is known of, as one the gate starts. */
export const standing = (status: ReviewStatus): Standing => ({
  status,
  answeredBy: Option.none(),
  refused: false,
  ranOut: Option.none(),
});

/**
 * Whether its post was given up and its author's retry would owe it again: one that sent findings
 * back, asks, or failed so that a retry gives the same answer, no person answered. A failed review
 * the agent can run again is run again instead; an approval holds nothing.
 */
export const unposted = (r: Standing): boolean =>
  r.postEnded === "given_up" &&
  Option.isNone(r.answeredBy) &&
  (r.status === "changes" ||
    r.status === "asks" ||
    (r.status === "failed" && (r.refused || Option.isSome(r.ranOut))));

/**
 * What the queue's first gate holds a PR for while its review stands as `r`: `hold`, but a review
 * made for another branch, or a post given up.
 */
export const holdOf = (r: Standing): Option.Option<Hold> =>
  r.retargeted !== undefined
    ? Option.some({ kind: "review_retargeted", ...r.retargeted })
    : unposted(r)
      ? Option.some({ kind: "review_unposted" })
      : hold(r.status);
