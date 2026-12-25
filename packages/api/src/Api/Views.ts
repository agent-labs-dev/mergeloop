// The views of `crates/web/src/api.rs` that other modules share, and the serde spellings of the
// core types they hold. Field order is the Rust's declaration order, a `#[serde(flatten)]`
// struct's fields inline where it sits.
import * as Schema from "effect/Schema";
import { HoldView, StageView } from "../v1.ts";
import { U32 } from "../Wire.ts";

/** A request field serde reads as `None` when it is missing or `null`. */
export const optional = <S extends Schema.Top>(schema: S) =>
  Schema.optionalKey(Schema.NullOr(schema));

/** `Provider`, lowercase: `OpenAi` is `openai`. */
export type ProviderId = "anthropic" | "openai" | "openrouter";
export const ProviderId: Schema.Codec<ProviderId> = Schema.Literals([
  "anthropic",
  "openai",
  "openrouter",
]);

/** `Depth`. */
export type Depth = "quick" | "standard" | "deep";
export const Depth: Schema.Codec<Depth> = Schema.Literals(["quick", "standard", "deep"]);

/** `Bar` as `BarText` writes it: a percent from 50 to 100, or `always_ask`. */
export type Bar = number | "always_ask";
export const Bar: Schema.Codec<Bar> = Schema.Union([
  Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 100 })),
  Schema.Literal("always_ask"),
]);

export type KindView = "security" | "migrations" | "dependencies" | "public_api" | "other";
export const KindView: Schema.Codec<KindView> = Schema.Literals([
  "security",
  "migrations",
  "dependencies",
  "public_api",
  "other",
]);

export interface BarView {
  readonly kind: KindView;
  readonly bar: Bar;
}
export const BarView: Schema.Codec<BarView> = Schema.Struct({ kind: KindView, bar: Bar });

export type AgentReviewStatusView =
  | "pending"
  | "running"
  | "asks"
  | "failed"
  | "approved"
  | "changes"
  | "stale";
export const AgentReviewStatusView: Schema.Codec<AgentReviewStatusView> = Schema.Literals([
  "pending",
  "running",
  "asks",
  "failed",
  "approved",
  "changes",
  "stale",
]);

export interface ReviewBriefView {
  readonly status: AgentReviewStatusView;
  readonly asks: number;
  readonly sent_back: number;
  readonly cleared: number;
  readonly asked: ReadonlyArray<string>;
  readonly answered_by: string | null;
  readonly failed: boolean;
}
export const ReviewBriefView: Schema.Codec<ReviewBriefView> = Schema.Struct({
  status: AgentReviewStatusView,
  asks: U32,
  sent_back: U32,
  cleared: U32,
  asked: Schema.Array(Schema.String),
  answered_by: Schema.NullOr(Schema.String),
  failed: Schema.Boolean,
});

export interface PersonView {
  readonly login: string;
  readonly avatar_url: string;
}
export const PersonView: Schema.Codec<PersonView> = Schema.Struct({
  login: Schema.String,
  avatar_url: Schema.String,
});

export interface ReviewView {
  readonly reviewer: PersonView;
  readonly approved: boolean;
}
export const ReviewView: Schema.Codec<ReviewView> = Schema.Struct({
  reviewer: PersonView,
  approved: Schema.Boolean,
});

export type ReviewDecisionView = "approved" | "review_required" | "changes_requested";
export const ReviewDecisionView: Schema.Codec<ReviewDecisionView> = Schema.Literals([
  "approved",
  "review_required",
  "changes_requested",
]);

export type ChecksView = "passed" | "failed" | "pending";
export const ChecksView: Schema.Codec<ChecksView> = Schema.Literals([
  "passed",
  "failed",
  "pending",
]);

/** `PullView`, which `EntryView` and `OpenPullView` flatten. */
export interface PullView {
  readonly title: string;
  readonly url: string;
  /** `None` for a deleted account. */
  readonly author: PersonView | null;
  readonly created_at: string;
  readonly head_ref: string;
  readonly fork: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly changed_files: number;
  readonly review_decision: ReviewDecisionView | null;
  readonly reviews: ReadonlyArray<ReviewView>;
  readonly requested: ReadonlyArray<PersonView>;
  readonly checks: ChecksView | null;
}
export const PullFields = {
  title: Schema.String,
  url: Schema.String,
  author: Schema.NullOr(PersonView),
  created_at: Schema.String,
  head_ref: Schema.String,
  fork: Schema.Boolean,
  additions: U32,
  deletions: U32,
  changed_files: U32,
  review_decision: Schema.NullOr(ReviewDecisionView),
  reviews: Schema.Array(ReviewView),
  requested: Schema.Array(PersonView),
  checks: Schema.NullOr(ChecksView),
};

export const PullView: Schema.Codec<PullView> = Schema.Struct(PullFields);

export interface LayerView {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly head_ref: string;
  readonly author: PersonView | null;
  readonly additions: number;
  readonly deletions: number;
  readonly checks: ChecksView | null;
}
export const LayerView: Schema.Codec<LayerView> = Schema.Struct({
  number: U32,
  title: Schema.String,
  url: Schema.String,
  head_ref: Schema.String,
  author: Schema.NullOr(PersonView),
  additions: U32,
  deletions: U32,
  checks: Schema.NullOr(ChecksView),
});

export type EntryStateView = "waiting" | "held" | "active";
export const EntryStateView: Schema.Codec<EntryStateView> = Schema.Literals([
  "waiting",
  "held",
  "active",
]);

export type ActiveStepView = "rebasing" | "checks" | "fixing" | "merging";
export const ActiveStepView: Schema.Codec<ActiveStepView> = Schema.Literals([
  "rebasing",
  "checks",
  "fixing",
  "merging",
]);

export interface EntryView extends PullView {
  readonly number: number;
  readonly stack_id: number | null;
  readonly priority: boolean;
  readonly state: EntryStateView;
  readonly stage: StageView | null;
  readonly step: ActiveStepView | null;
  readonly fixes: number;
  readonly fix_budget: number;
  readonly detail: string | null;
  readonly hold: HoldView | null;
  readonly layers: ReadonlyArray<number>;
  readonly stack: ReadonlyArray<LayerView>;
  readonly review: ReviewBriefView | null;
}
export const EntryView: Schema.Codec<EntryView> = Schema.Struct({
  number: U32,
  stack_id: Schema.NullOr(U32),
  priority: Schema.Boolean,
  state: EntryStateView,
  stage: Schema.NullOr(StageView),
  step: Schema.NullOr(ActiveStepView),
  fixes: U32,
  fix_budget: U32,
  detail: Schema.NullOr(Schema.String),
  hold: Schema.NullOr(HoldView),
  ...PullFields,
  layers: Schema.Array(U32),
  stack: Schema.Array(LayerView),
  review: Schema.NullOr(ReviewBriefView),
});

export interface LaneView {
  readonly repo: string;
  readonly trunk: string;
  readonly entries: ReadonlyArray<EntryView>;
  readonly batch: number | null;
  /**
   * Not the Rust's: why the repo's queue cannot be shown or does not run as it should, its object
   * unreachable or its alarms failing. On a repo's lanes, or on an entry of its own with no trunk.
   */
  readonly unavailable?: string;
}
export const LaneView: Schema.Codec<LaneView> = Schema.Struct({
  repo: Schema.String,
  trunk: Schema.String,
  entries: Schema.Array(EntryView),
  batch: Schema.NullOr(U32),
  unavailable: Schema.optionalKey(Schema.String),
});
