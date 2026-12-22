// The versioned API under `/api/v1`, for other apps, and the views it shares with the dashboard's
// routes. The wire shapes of `crates/web/src/v1.rs`: snake_case keys in declaration order, and
// `null` where Rust has `None`.
import * as Schema from "effect/Schema";
import { U32 } from "./Wire.ts";

export type StageView = "rebase" | "checks" | "review" | "lane";
export const StageView: Schema.Codec<StageView> = Schema.Literals([
  "rebase",
  "checks",
  "review",
  "lane",
]);

export type SpendTaskView = "rebase" | "fix" | "review";
export const SpendTaskView: Schema.Codec<SpendTaskView> = Schema.Literals([
  "rebase",
  "fix",
  "review",
]);

export type RepoStateView = "on" | "off" | "paused";
export const RepoStateView: Schema.Codec<RepoStateView> = Schema.Literals(["on", "off", "paused"]);

export type SwitchView = "on" | "off";
export const SwitchView: Schema.Codec<SwitchView> = Schema.Literals(["on", "off"]);

export type QueueStateView = "waiting" | "running" | "held";
export const QueueStateView: Schema.Codec<QueueStateView> = Schema.Literals([
  "waiting",
  "running",
  "held",
]);

const HOLD_REASONS = [
  "draft",
  "review_required",
  "changes_requested",
  "workflow_approval",
  "fork_edits_off",
  "no_queue",
  "no_subscription",
  "fair_use_limit",
  "prep_rebasing",
  "prep_checks",
  "prep_fixing",
  "agent_unavailable",
  "reviewing",
  "review_asks",
  "review_failed",
  "review_unposted",
  "review_retargeted",
  "review_changes",
  "unresolved_threads",
  "other_queue",
] as const;
export type HoldReasonView = (typeof HOLD_REASONS)[number];
export const HoldReasonView: Schema.Codec<HoldReasonView> = Schema.Literals(HOLD_REASONS);

export interface HoldView {
  readonly reason: HoldReasonView;
  /** The stack's layer that holds it, for a stack. */
  readonly layer: number | null;
  /** The reason as the PR's comment says it. */
  readonly message: string;
}
export const HoldView: Schema.Codec<HoldView> = Schema.Struct({
  reason: HoldReasonView,
  layer: Schema.NullOr(U32),
  message: Schema.String,
});

export interface AgentTaskView {
  readonly task: SpendTaskView;
  /** As in the config file: `anthropic`, `openai` or `openrouter`. */
  readonly provider: string;
}
export const AgentTaskView: Schema.Codec<AgentTaskView> = Schema.Struct({
  task: SpendTaskView,
  provider: Schema.String,
});

export interface MissingKeyView {
  readonly tasks: ReadonlyArray<AgentTaskView>;
  readonly message: string;
  readonly settings_url: string;
}
export const MissingKeyView: Schema.Codec<MissingKeyView> = Schema.Struct({
  tasks: Schema.Array(AgentTaskView),
  message: Schema.String,
  settings_url: Schema.String,
});

export interface RepoStatusView {
  readonly state: RepoStateView;
  readonly installed: boolean;
  readonly has_config: boolean;
  /** `forced` in the Rust, renamed `override`. */
  readonly override: SwitchView | null;
  readonly config_error: string | null;
  readonly hold: HoldView | null;
  readonly missing_key: MissingKeyView | null;
}
export const RepoStatusView: Schema.Codec<RepoStatusView> = Schema.Struct({
  state: RepoStateView,
  installed: Schema.Boolean,
  has_config: Schema.Boolean,
  override: Schema.NullOr(SwitchView),
  config_error: Schema.NullOr(Schema.String),
  hold: Schema.NullOr(HoldView),
  missing_key: Schema.NullOr(MissingKeyView),
});

export interface StackView {
  /** GitHub's id of the stack, which is no PR number. */
  readonly id: number;
  /** Its PRs, bottom to top. */
  readonly layers: ReadonlyArray<number>;
}
export const StackView: Schema.Codec<StackView> = Schema.Struct({
  id: U32,
  layers: Schema.Array(U32),
});

export interface QueueView {
  readonly trunk: string;
  readonly state: QueueStateView;
  readonly stage: StageView | null;
  readonly hold: HoldView | null;
  readonly priority: boolean;
  /** From 1: running PRs first, held PRs last. */
  readonly position: number;
  readonly stack: StackView | null;
  readonly batch_pr: number | null;
}
export const QueueView: Schema.Codec<QueueView> = Schema.Struct({
  trunk: Schema.String,
  state: QueueStateView,
  stage: Schema.NullOr(StageView),
  hold: Schema.NullOr(HoldView),
  priority: Schema.Boolean,
  position: U32,
  stack: Schema.NullOr(StackView),
  batch_pr: Schema.NullOr(U32),
});

export interface MergedView {
  readonly at: string;
  /** The merge commit. */
  readonly sha: string;
}
export const MergedView: Schema.Codec<MergedView> = Schema.Struct({
  at: Schema.String,
  sha: Schema.String,
});

export interface EjectedView {
  readonly at: string;
  readonly reason: string;
}
export const EjectedView: Schema.Codec<EjectedView> = Schema.Struct({
  at: Schema.String,
  reason: Schema.String,
});

/** What MergeLoop knows of a PR. `queue`, `merged` and `ejected` are all null for a PR never queued. */
export interface PullStateView {
  /** `owner/name`. */
  readonly repo: string;
  readonly number: number;
  /** The PR in the dashboard. */
  readonly url: string;
  /** Whether the repo uses MergeLoop. */
  readonly mergeloop: RepoStatusView;
  readonly queue: QueueView | null;
  readonly merged: MergedView | null;
  readonly ejected: EjectedView | null;
}
export const PullStateFields = {
  repo: Schema.String,
  number: U32,
  url: Schema.String,
  mergeloop: RepoStatusView,
  queue: Schema.NullOr(QueueView),
  merged: Schema.NullOr(MergedView),
  ejected: Schema.NullOr(EjectedView),
};
export const PullStateView: Schema.Codec<PullStateView> = Schema.Struct(PullStateFields);

export interface PullsView {
  readonly pulls: ReadonlyArray<PullStateView>;
}
export const PullsView: Schema.Codec<PullsView> = Schema.Struct({
  pulls: Schema.Array(PullStateView),
});
