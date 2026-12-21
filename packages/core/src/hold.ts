// Why a queued PR keeps its place instead of merging. Ported from `crates/core/src/hold.rs`.
// Serialized as serde's `tag = "kind", rename_all = "snake_case"` does: `kind` first, then the
// variant's fields in declaration order.
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { PrNumber } from "./pr.ts";
import * as ReviewStatus from "./reviewStatus.ts";
import { defaultArray, U32 } from "./serde.ts";

/** Why a queued PR keeps its place instead of merging. Its text is what the PR's comment and event say. */
export type Hold =
  | { readonly kind: "draft" }
  /** A required review is missing. */
  | { readonly kind: "review_required" }
  /** A reviewer whose approval is required requested changes. */
  | { readonly kind: "changes_requested" }
  /** A fork PR's workflow runs wait for a maintainer to approve them. */
  | { readonly kind: "workflow_approval" }
  /**
   * A fork PR behind its trunk, whose author has not allowed edits by maintainers: the queue
   * cannot push its rebase.
   */
  | { readonly kind: "fork_edits_off"; readonly trunk: string }
  /** It targets a branch without a queue. */
  | { readonly kind: "no_queue"; readonly base: string; readonly queues: ReadonlyArray<string> }
  /** A private repo, without a subscription. */
  | { readonly kind: "no_subscription" }
  /** The public repos of the account queued too much in the last hour. */
  | { readonly kind: "fair_use_limit" }
  /** Getting ready off the lane: the agent resolves its conflict with the trunk. */
  | { readonly kind: "prep_rebasing" }
  /**
   * Getting ready off the lane: its checks run. `waiting` names the required checks it waits
   * for, bottom layer first; empty only for a hold saved before they were named, which the next
   * tick names again.
   */
  | { readonly kind: "prep_checks"; readonly waiting: ReadonlyArray<string> }
  /** Getting ready off the lane: the agent fixes its failed checks. */
  | { readonly kind: "prep_fixing" }
  /**
   * Getting ready off the lane, the agent could not run, for a reason outside the PR, as a key
   * out of credit: a person restores it, and the agent tries again.
   */
  | { readonly kind: "agent_unavailable"; readonly reason: string }
  /** The agent is reviewing it, the queue's first gate. */
  | { readonly kind: "reviewing" }
  /** The agent's review asks a human about what it was not sure of. */
  | { readonly kind: "review_asks" }
  /** The agent's review failed: its author may retry it, or a human reviews the PR instead. */
  | { readonly kind: "review_failed" }
  /** Its review's post was given up: its author can post it again, or push. */
  | { readonly kind: "review_unposted" }
  /**
   * Its review at this head was made for `reviewed_for`, the branch it merged into then, not
   * `trunk`, the one it merges into now: a push has it reviewed for `trunk`.
   */
  | { readonly kind: "review_retargeted"; readonly reviewed_for: string; readonly trunk: string }
  /**
   * The agent sent findings back to the author, or a human answering its review asked for
   * changes: it waits for a push, or for the author to resolve the review's threads.
   */
  | { readonly kind: "review_changes" }
  /**
   * Review threads on it are unresolved: the review's gate waits for them all, as the workspace
   * or the repo asks.
   */
  | { readonly kind: "unresolved_threads"; readonly count: number }
  /**
   * PR `number` of it is in `trunk`'s queue: it keeps its place until that queue lets the PR go.
   * The queue's own move, not the Rust's: no comment says it. `over` is the hold of its own it had
   * when it began to wait, which its author was told of: told its end, or another hold, once.
   */
  | {
      readonly kind: "other_queue";
      readonly trunk: string;
      readonly number: PrNumber;
      readonly over?: Hold;
    }
  /** A layer of the stack is not ready. */
  | { readonly kind: "layer"; readonly number: PrNumber; readonly hold: Hold };

/** The JSON form: as `Hold`, except that `prep_checks` may lack `waiting` (serde's `default`). */
export type HoldEncoded =
  | Exclude<Hold, { readonly kind: "prep_checks" | "layer" | "other_queue" }>
  | { readonly kind: "prep_checks"; readonly waiting?: ReadonlyArray<string> }
  | {
      readonly kind: "other_queue";
      readonly trunk: string;
      readonly number: number;
      readonly over?: HoldEncoded;
    }
  | { readonly kind: "layer"; readonly number: number; readonly hold: HoldEncoded };

const unit = <const K extends string>(kind: K) => Schema.Struct({ kind: Schema.Literal(kind) });

export const Hold: Schema.Codec<Hold, HoldEncoded> = Schema.Union([
  unit("draft"),
  unit("review_required"),
  unit("changes_requested"),
  unit("workflow_approval"),
  Schema.Struct({ kind: Schema.Literal("fork_edits_off"), trunk: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("no_queue"),
    base: Schema.String,
    queues: Schema.Array(Schema.String),
  }),
  unit("no_subscription"),
  unit("fair_use_limit"),
  unit("prep_rebasing"),
  Schema.Struct({
    kind: Schema.Literal("prep_checks"),
    waiting: defaultArray(Schema.String),
  }),
  unit("prep_fixing"),
  Schema.Struct({ kind: Schema.Literal("agent_unavailable"), reason: Schema.String }),
  unit("reviewing"),
  unit("review_asks"),
  unit("review_failed"),
  unit("review_unposted"),
  Schema.Struct({
    kind: Schema.Literal("review_retargeted"),
    reviewed_for: Schema.String,
    trunk: Schema.String,
  }),
  unit("review_changes"),
  Schema.Struct({ kind: Schema.Literal("unresolved_threads"), count: U32 }),
  Schema.Struct({
    kind: Schema.Literal("other_queue"),
    trunk: Schema.String,
    number: PrNumber,
    over: Schema.optionalKey(Schema.suspend((): Schema.Codec<Hold, HoldEncoded> => Hold)),
  }),
  Schema.Struct({
    kind: Schema.Literal("layer"),
    number: PrNumber,
    hold: Schema.suspend((): Schema.Codec<Hold, HoldEncoded> => Hold),
  }),
]);

/** Rust's derived `PartialEq`. */
export const equals = (a: Hold, b: Hold): boolean => Equal.equals(a, b);

/** The hold itself, without the stack layer it is on. */
export const innermost = (hold: Hold): Hold =>
  hold.kind === "layer" ? innermost(hold.hold) : hold;

/** Held by the agent's review, the queue's first gate of a PR's own. */
export const ofReview = (hold: Hold): boolean => {
  const inner = innermost(hold);
  switch (inner.kind) {
    case "reviewing":
    case "review_asks":
    case "review_failed":
    case "review_unposted":
    case "review_retargeted":
    case "review_changes":
    case "unresolved_threads":
      return true;
    case "prep_rebasing":
    case "prep_checks":
    case "prep_fixing":
    case "agent_unavailable":
    case "draft":
    case "review_required":
    case "changes_requested":
    case "workflow_approval":
    case "fork_edits_off":
    case "no_queue":
    case "no_subscription":
    case "fair_use_limit":
    case "other_queue":
      return false;
    case "layer":
      throw new Error("innermost is no layer");
  }
};

/** Whether it is getting ready off the lane, which needs nobody. */
export const ofPrep = (hold: Hold): boolean => {
  const kind = innermost(hold).kind;
  return kind === "prep_rebasing" || kind === "prep_checks" || kind === "prep_fixing";
};

/**
 * What the agent's review holds a unit for: the first of its layers, bottom to top, whose
 * newest review does not let it on, each layer with that review's status. A stack's hold names
 * the layer; one PR's is the review's own.
 */
export const ofReviews = (
  stacked: boolean,
  layers: Iterable<readonly [PrNumber, ReviewStatus.Standing]>,
): Option.Option<Hold> => {
  for (const [number, review] of layers) {
    const hold = ReviewStatus.holdOf(review);
    if (Option.isSome(hold)) {
      return Option.some(stacked ? { kind: "layer", number, hold: hold.value } : hold.value);
    }
  }
  return Option.none();
};

/** The stack layer it is on, if a layer holds the stack. */
export const layer = (hold: Hold): Option.Option<PrNumber> =>
  hold.kind === "layer" ? Option.some(hold.number) : Option.none();

/** Rust's `Display`: what the PR's comment and event say. */
export const display = (hold: Hold): string => {
  switch (hold.kind) {
    case "draft":
      return "the PR is a draft";
    case "review_required":
      return "waiting for a required review";
    case "changes_requested":
      return "a reviewer requested changes, and their approval is required";
    case "workflow_approval":
      return "waiting for a maintainer to approve its workflow runs";
    case "fork_edits_off":
      return `it is behind \`${hold.trunk}\`, and MergeLoop can push the rebase to its fork only once its author allows edits by maintainers`;
    case "no_queue": {
      const queues = hold.queues.map((b) => `\`${b}\``);
      return `targets \`${hold.base}\`, which has no queue (queues: ${queues.join(", ")}; \`branches\` in the config file adds one)`;
    }
    case "no_subscription":
      return "private repos need a MergeLoop subscription";
    case "fair_use_limit":
      return "over the fair-use limit of public repos";
    case "prep_rebasing":
      return "the agent is resolving its conflict";
    case "prep_checks":
      return hold.waiting.length === 0
        ? "its checks are running"
        : `its checks are running: ${hold.waiting.join(", ")}`;
    case "prep_fixing":
      return "the agent is fixing its checks";
    case "agent_unavailable":
      return `MergeLoop's agent cannot run, for a reason outside the PR (${hold.reason}): it tries again on its own, after a workspace admin restores its key or its credit if they ran out`;
    case "reviewing":
      return "the agent is reviewing it";
    case "review_asks":
      return "the agent's review asks a human, in its threads on GitHub, about what it was not sure of";
    case "review_failed":
      return "the agent's review failed, and `get_agent_review` says why: unless it `refused` the PR or `ran_out` of its time or turns, its author can retry it with `retry_agent_review`, or a human reviews the PR on GitHub instead, approving it or requesting changes";
    case "review_unposted":
      return "MergeLoop's review of this PR's head could not be posted in full: its author can post it again with `retry_agent_review`, or push, and it is reviewed again";
    case "review_retargeted":
      return `its review was for \`${hold.reviewed_for}\`, not \`${hold.trunk}\`: push a new commit to have it reviewed for \`${hold.trunk}\``;
    case "review_changes":
      return "its review sent changes back to the author: it goes on once they resolve each comment, or push and it is reviewed again";
    case "unresolved_threads":
      return hold.count === 1
        ? "1 review comment is unresolved: resolve it to go on"
        : `${hold.count} review comments are unresolved: resolve them to go on`;
    case "other_queue":
      return `#${hold.number} is in \`${hold.trunk}\`'s queue: it waits there, and keeps its place here until that queue lets it go`;
    case "layer":
      return `#${hold.number} is not ready: ${display(hold.hold)}`;
  }
};
