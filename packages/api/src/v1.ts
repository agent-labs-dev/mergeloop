// The versioned API under `/api/v1`, for other apps. The wire shapes match
// `crates/web/src/v1.rs`: snake_case keys, and `null` where Rust has `None`.
import * as Schema from "effect/Schema";

const U32 = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4_294_967_295 }));

export const StageView = Schema.Literals(["rebase", "checks", "review", "lane"]);
export const SpendTaskView = Schema.Literals(["rebase", "fix", "review"]);
export const RepoStateView = Schema.Literals(["on", "off", "paused"]);
export const SwitchView = Schema.Literals(["on", "off"]);
export const QueueStateView = Schema.Literals(["waiting", "running", "held"]);
export const HoldReasonView = Schema.Literals([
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
  "review_changes",
  "unresolved_threads",
]);

export class HoldView extends Schema.Class<HoldView>("HoldView")({
  reason: HoldReasonView,
  /** The stack's layer that holds it, for a stack. */
  layer: Schema.NullOr(U32),
  /** The reason as the PR's comment says it. */
  message: Schema.String,
}) {}

export class AgentTaskView extends Schema.Class<AgentTaskView>("AgentTaskView")({
  task: SpendTaskView,
  /** As in the config file: `anthropic`, `openai` or `openrouter`. */
  provider: Schema.String,
}) {}

export class MissingKeyView extends Schema.Class<MissingKeyView>("MissingKeyView")({
  tasks: Schema.Array(AgentTaskView),
  message: Schema.String,
  settings_url: Schema.String,
}) {}

export class RepoStatusView extends Schema.Class<RepoStatusView>("RepoStatusView")({
  state: RepoStateView,
  installed: Schema.Boolean,
  has_config: Schema.Boolean,
  override: Schema.NullOr(SwitchView),
  config_error: Schema.NullOr(Schema.String),
  hold: Schema.NullOr(HoldView),
  missing_key: Schema.NullOr(MissingKeyView),
}) {}

export class StackView extends Schema.Class<StackView>("StackView")({
  /** GitHub's id of the stack, which is no PR number. */
  id: U32,
  /** Its PRs, bottom to top. */
  layers: Schema.Array(U32),
}) {}

export class QueueView extends Schema.Class<QueueView>("QueueView")({
  trunk: Schema.String,
  state: QueueStateView,
  stage: Schema.NullOr(StageView),
  hold: Schema.NullOr(HoldView),
  priority: Schema.Boolean,
  /** From 1: running PRs first, held PRs last. */
  position: U32,
  stack: Schema.NullOr(StackView),
  batch_pr: Schema.NullOr(U32),
}) {}

export class MergedView extends Schema.Class<MergedView>("MergedView")({
  at: Schema.String,
  /** The merge commit. */
  sha: Schema.String,
}) {}

export class EjectedView extends Schema.Class<EjectedView>("EjectedView")({
  at: Schema.String,
  reason: Schema.String,
}) {}

/**
 * What MergeLoop knows of a PR. `queue`, `merged` and `ejected` are all null for a PR that
 * was never in a queue.
 */
export class PullStateView extends Schema.Class<PullStateView>("PullStateView")({
  /** `owner/name`. */
  repo: Schema.String,
  number: U32,
  /** The PR in the dashboard. */
  url: Schema.String,
  /** Whether the repo uses MergeLoop. */
  mergeloop: RepoStatusView,
  queue: Schema.NullOr(QueueView),
  merged: Schema.NullOr(MergedView),
  ejected: Schema.NullOr(EjectedView),
}) {}
