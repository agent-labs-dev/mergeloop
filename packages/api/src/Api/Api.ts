// The dashboard's workspace routes of `crates/web/src/api.rs`: queues, open PRs, events, history,
// repos and their settings, model keys. Each is an agent's tool too. In four groups, as `ROUTES`
// puts other modules' routes between them, so the table keeps its order.
import { CallerMiddleware } from "@mergeloop/auth";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Schema from "effect/Schema";
import { group, tool } from "../Agent.ts";
import { Body } from "../Errors.ts";
import {
  EjectedView,
  PullStateFields,
  type PullStateView,
  QueueView,
  RepoStatusView,
  SpendTaskView,
} from "../v1.ts";
import {
  F64,
  I64,
  I64Param,
  Segment,
  U32,
  U32Param,
  U64Param,
  WorkspaceParams,
  WorkspacePullParams,
  WorkspaceRepoParams,
} from "../Wire.ts";
import { RepoReviewIn, RepoReviewView } from "./Review.ts";
import { LaneView, optional, PersonView, ProviderId, PullFields, type PullView } from "./Views.ts";

export interface SpendView {
  readonly task: SpendTaskView;
  readonly done: boolean;
  readonly files: string;
  readonly turns: number;
  readonly cost_usd: number | null;
  readonly model: string | null;
  readonly effort: string | null;
}
export const SpendView: Schema.Codec<SpendView> = Schema.Struct({
  task: SpendTaskView,
  done: Schema.Boolean,
  files: Schema.String,
  turns: U32,
  cost_usd: Schema.NullOr(F64),
  model: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(Schema.String),
});

export interface EventView {
  readonly repo: string;
  readonly pr: number;
  readonly at: string;
  readonly kind: string;
  readonly message: string;
  readonly spend: SpendView | null;
}
export const EventView: Schema.Codec<EventView> = Schema.Struct({
  repo: Schema.String,
  pr: U32,
  at: Schema.String,
  kind: Schema.String,
  message: Schema.String,
  spend: Schema.NullOr(SpendView),
});

export type OutcomeView = "merged" | "ejected" | "removed";
export const OutcomeView: Schema.Codec<OutcomeView> = Schema.Literals([
  "merged",
  "ejected",
  "removed",
]);

export type StepView = "waiting" | "held" | "rebasing" | "checks" | "fixing";
export const StepView: Schema.Codec<StepView> = Schema.Literals([
  "waiting",
  "held",
  "rebasing",
  "checks",
  "fixing",
]);

export interface StepTimeView {
  readonly step: StepView;
  readonly secs: number;
}
export const StepTimeView: Schema.Codec<StepTimeView> = Schema.Struct({
  step: StepView,
  secs: F64,
});

export interface ExitView {
  readonly id: number;
  readonly repo: string;
  readonly trunk: string;
  readonly number: number;
  readonly outcome: OutcomeView;
  readonly detail: string;
  readonly title: string;
  readonly url: string;
  readonly author: PersonView | null;
  readonly fork: boolean;
  readonly enqueued_at: string | null;
  readonly steps: ReadonlyArray<StepTimeView>;
  readonly at: string;
}
export const ExitView: Schema.Codec<ExitView> = Schema.Struct({
  id: I64,
  repo: Schema.String,
  trunk: Schema.String,
  number: U32,
  outcome: OutcomeView,
  detail: Schema.String,
  title: Schema.String,
  url: Schema.String,
  author: Schema.NullOr(PersonView),
  fork: Schema.Boolean,
  enqueued_at: Schema.NullOr(Schema.String),
  steps: Schema.Array(StepTimeView),
  at: Schema.String,
});

export interface ExitsPage {
  readonly exits: ReadonlyArray<ExitView>;
  /** `before` for the next page. `None` on the last. */
  readonly next: number | null;
}
export const ExitsPage: Schema.Codec<ExitsPage> = Schema.Struct({
  exits: Schema.Array(ExitView),
  next: Schema.NullOr(I64),
});

export interface StatsView {
  readonly repo: string | null;
  readonly merged: number;
  readonly ejected: number;
  readonly removed: number;
  readonly p50_secs: number | null;
  readonly p95_secs: number | null;
}
export const StatsView: Schema.Codec<StatsView> = Schema.Struct({
  repo: Schema.NullOr(Schema.String),
  merged: U32,
  ejected: U32,
  removed: U32,
  p50_secs: Schema.NullOr(F64),
  p95_secs: Schema.NullOr(F64),
});

export interface DeveloperStatsView {
  readonly author: PersonView;
  readonly bot: boolean;
  readonly merged: number;
  readonly ejected: number;
  readonly removed: number;
  readonly p50_secs: number | null;
  readonly p95_secs: number | null;
}
export const DeveloperStatsView: Schema.Codec<DeveloperStatsView> = Schema.Struct({
  author: PersonView,
  bot: Schema.Boolean,
  merged: U32,
  ejected: U32,
  removed: U32,
  p50_secs: Schema.NullOr(F64),
  p95_secs: Schema.NullOr(F64),
});

export interface StepStatsView {
  readonly step: StepView;
  readonly mean_secs: number;
  readonly p50_secs: number;
  readonly p95_secs: number;
}
export const StepStatsView: Schema.Codec<StepStatsView> = Schema.Struct({
  step: StepView,
  mean_secs: F64,
  p50_secs: F64,
  p95_secs: F64,
});

export interface LlmRunsView {
  readonly runs: number;
  readonly failed: number;
  readonly turns: number;
  readonly cost_usd: number;
  readonly unpriced: number;
}
export const LlmRunsView: Schema.Codec<LlmRunsView> = Schema.Struct({
  runs: U32,
  failed: U32,
  turns: U32,
  cost_usd: F64,
  unpriced: U32,
});

export interface LlmStatsView {
  readonly model: string | null;
  readonly effort: string | null;
  readonly rebase: LlmRunsView;
  readonly fix: LlmRunsView;
  readonly review: LlmRunsView;
}
export const LlmStatsView: Schema.Codec<LlmStatsView> = Schema.Struct({
  model: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(Schema.String),
  rebase: LlmRunsView,
  fix: LlmRunsView,
  review: LlmRunsView,
});

export interface HistoryStatsView {
  readonly current: ReadonlyArray<StatsView>;
  readonly previous: ReadonlyArray<StatsView>;
  readonly developers: ReadonlyArray<DeveloperStatsView>;
  readonly merged_by_day: ReadonlyArray<number>;
  readonly steps: ReadonlyArray<StepStatsView>;
  readonly llms: ReadonlyArray<LlmStatsView>;
}
export const HistoryStatsView: Schema.Codec<HistoryStatsView> = Schema.Struct({
  current: Schema.Array(StatsView),
  previous: Schema.Array(StatsView),
  developers: Schema.Array(DeveloperStatsView),
  merged_by_day: Schema.Array(U32),
  steps: Schema.Array(StepStatsView),
  llms: Schema.Array(LlmStatsView),
});

export interface RepoView {
  readonly repo: string;
  readonly private: boolean;
  readonly on: boolean;
  readonly enabled: boolean | null;
  readonly has_config: boolean;
  readonly config_error: string | null;
}
export const RepoView: Schema.Codec<RepoView> = Schema.Struct({
  repo: Schema.String,
  private: Schema.Boolean,
  on: Schema.Boolean,
  enabled: Schema.NullOr(Schema.Boolean),
  has_config: Schema.Boolean,
  config_error: Schema.NullOr(Schema.String),
});

export interface TaskModelView {
  readonly provider: ProviderId;
  readonly model: string;
}
export const TaskModelView: Schema.Codec<TaskModelView> = Schema.Struct({
  provider: ProviderId,
  model: Schema.String,
});

export interface ModelOverridesView {
  readonly rebase: TaskModelView | null;
  readonly fix: TaskModelView | null;
  readonly review: TaskModelView | null;
}
export const ModelOverridesView: Schema.Codec<ModelOverridesView> = Schema.Struct({
  rebase: Schema.NullOr(TaskModelView),
  fix: Schema.NullOr(TaskModelView),
  review: Schema.NullOr(TaskModelView),
});

/** As a request reads it: each override may be left out (`#[serde(default)]` on the struct's `Option`s). */
const ModelOverridesIn = Schema.Struct({
  rebase: optional(TaskModelView),
  fix: optional(TaskModelView),
  review: optional(TaskModelView),
});

export interface RepoSettingsView {
  readonly label: string;
  readonly batch_size: number;
  readonly provider: ProviderId;
  readonly model: string;
  readonly effort: string;
  readonly overrides: ModelOverridesView;
  readonly verify: ReadonlyArray<string>;
  readonly fix_ci: boolean;
  readonly fix_ci_attempts: number;
  readonly branches: ReadonlyArray<string>;
  readonly up_to_date_paths: ReadonlyArray<string>;
  readonly review: RepoReviewView;
}
export const RepoSettingsView: Schema.Codec<RepoSettingsView> = Schema.Struct({
  label: Schema.String,
  batch_size: U32,
  provider: ProviderId,
  model: Schema.String,
  effort: Schema.String,
  overrides: ModelOverridesView,
  verify: Schema.Array(Schema.String),
  fix_ci: Schema.Boolean,
  fix_ci_attempts: U32,
  branches: Schema.Array(Schema.String),
  up_to_date_paths: Schema.Array(Schema.String),
  review: RepoReviewView,
});

/** `RepoSettingsView` as `propose_repo_config` reads it: `overrides` and `review` default. */
export const RepoSettingsIn = Schema.Struct({
  label: Schema.String,
  batch_size: U32,
  provider: ProviderId,
  model: Schema.String,
  effort: Schema.String,
  overrides: Schema.optionalKey(ModelOverridesIn),
  verify: Schema.Array(Schema.String),
  fix_ci: Schema.Boolean,
  fix_ci_attempts: U32,
  branches: Schema.Array(Schema.String),
  up_to_date_paths: Schema.Array(Schema.String),
  review: Schema.optionalKey(RepoReviewIn),
});

export interface PullRequestRef {
  readonly number: number;
  readonly url: string;
}
export const PullRequestRef: Schema.Codec<PullRequestRef> = Schema.Struct({
  number: U32,
  url: Schema.String,
});

export interface ModelView {
  readonly id: string;
  readonly name: string;
}
export const ModelView: Schema.Codec<ModelView> = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
});

export interface ProviderView {
  readonly id: string;
  readonly name: string;
  readonly models: ReadonlyArray<ModelView>;
}
export const ProviderView: Schema.Codec<ProviderView> = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  models: Schema.Array(ModelView),
});

export interface RepoConfigView {
  readonly settings: RepoSettingsView;
  readonly defaults: RepoSettingsView;
  readonly follows: boolean;
  readonly efforts: ReadonlyArray<string>;
  readonly providers: ReadonlyArray<ProviderView>;
  readonly path: string;
  readonly default_branch: string;
  readonly has_file: boolean;
  readonly error: string | null;
  readonly pull_request: PullRequestRef | null;
}
export const RepoConfigView: Schema.Codec<RepoConfigView> = Schema.Struct({
  settings: RepoSettingsView,
  defaults: RepoSettingsView,
  follows: Schema.Boolean,
  efforts: Schema.Array(Schema.String),
  providers: Schema.Array(ProviderView),
  path: Schema.String,
  default_branch: Schema.String,
  has_file: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  pull_request: Schema.NullOr(PullRequestRef),
});

export interface SecretView {
  readonly hint: string;
  readonly updated_at: string;
}
export const SecretView: Schema.Codec<SecretView> = Schema.Struct({
  hint: Schema.String,
  updated_at: Schema.String,
});

export interface ApiKeyView {
  readonly provider: ProviderView;
  readonly key: SecretView | null;
}
export const ApiKeyView: Schema.Codec<ApiKeyView> = Schema.Struct({
  provider: ProviderView,
  key: Schema.NullOr(SecretView),
});

export interface ChatGptSignInView {
  readonly user_code: string;
  readonly verification_url: string;
  readonly interval_secs: number;
}
export const ChatGptSignInView: Schema.Codec<ChatGptSignInView> = Schema.Struct({
  user_code: Schema.String,
  verification_url: Schema.String,
  interval_secs: U32,
});

export interface ChatGptView {
  readonly login: SecretView | null;
  readonly sign_in: ChatGptSignInView | null;
}
export const ChatGptView: Schema.Codec<ChatGptView> = Schema.Struct({
  login: Schema.NullOr(SecretView),
  sign_in: Schema.NullOr(ChatGptSignInView),
});

export interface SettingsView {
  readonly api_keys: ReadonlyArray<ApiKeyView>;
  readonly chatgpt: ChatGptView;
}
export const SettingsView: Schema.Codec<SettingsView> = Schema.Struct({
  api_keys: Schema.Array(ApiKeyView),
  chatgpt: ChatGptView,
});

export interface QueuedView {
  readonly message: string;
  readonly mergeloop: RepoStatusView;
}
export const QueuedView: Schema.Codec<QueuedView> = Schema.Struct({
  message: Schema.String,
  mergeloop: RepoStatusView,
});

/** `PullStateView` flattened, then the latest events. */
export interface PullStatusView extends PullStateView {
  readonly events: ReadonlyArray<EventView>;
}
export const PullStatusView: Schema.Codec<PullStatusView> = Schema.Struct({
  ...PullStateFields,
  events: Schema.Array(EventView),
});

export interface OpenPullView extends PullView {
  readonly repo: string;
  readonly number: number;
  readonly draft: boolean;
  readonly base_ref: string;
  readonly labels: ReadonlyArray<string>;
  readonly dashboard_url: string;
  readonly queue: QueueView | null;
  readonly ejected: EjectedView | null;
}
export const OpenPullView: Schema.Codec<OpenPullView> = Schema.Struct({
  repo: Schema.String,
  number: U32,
  draft: Schema.Boolean,
  base_ref: Schema.String,
  labels: Schema.Array(Schema.String),
  ...PullFields,
  dashboard_url: Schema.String,
  queue: Schema.NullOr(QueueView),
  ejected: Schema.NullOr(EjectedView),
});

export interface WorkspaceDefaultsView {
  readonly label: string;
  readonly batch_size: number;
  readonly provider: ProviderId;
  readonly model: string;
  readonly effort: string;
  readonly overrides: ModelOverridesView;
  readonly fix_ci: boolean;
  readonly fix_ci_attempts: number;
}
export const WorkspaceDefaultsView: Schema.Codec<WorkspaceDefaultsView> = Schema.Struct({
  label: Schema.String,
  batch_size: U32,
  provider: ProviderId,
  model: Schema.String,
  effort: Schema.String,
  overrides: ModelOverridesView,
  fix_ci: Schema.Boolean,
  fix_ci_attempts: U32,
});

/** As `set_repo_defaults` reads it: `overrides` defaults. */
export const WorkspaceDefaultsIn = Schema.Struct({
  label: Schema.String,
  batch_size: U32,
  provider: ProviderId,
  model: Schema.String,
  effort: Schema.String,
  overrides: Schema.optionalKey(ModelOverridesIn),
  fix_ci: Schema.Boolean,
  fix_ci_attempts: U32,
});

export interface RepoDefaultsView {
  readonly defaults: WorkspaceDefaultsView;
  readonly efforts: ReadonlyArray<string>;
  readonly providers: ReadonlyArray<ProviderView>;
}
export const RepoDefaultsView: Schema.Codec<RepoDefaultsView> = Schema.Struct({
  defaults: WorkspaceDefaultsView,
  efforts: Schema.Array(Schema.String),
  providers: Schema.Array(ProviderView),
});

export type SkillStateView = "current" | "outdated" | "missing";
export const SkillStateView: Schema.Codec<SkillStateView> = Schema.Literals([
  "current",
  "outdated",
  "missing",
]);

export interface SkillView {
  readonly state: SkillStateView;
  readonly paths: ReadonlyArray<string>;
  readonly legacy: ReadonlyArray<string>;
  readonly default_branch: string;
  readonly pull_request: PullRequestRef | null;
  readonly pull_request_current: boolean;
}
export const SkillView: Schema.Codec<SkillView> = Schema.Struct({
  state: SkillStateView,
  paths: Schema.Array(Schema.String),
  legacy: Schema.Array(Schema.String),
  default_branch: Schema.String,
  pull_request: Schema.NullOr(PullRequestRef),
  pull_request_current: Schema.Boolean,
});

export type UpdatedFileView = "settings" | "skill";
export const UpdatedFileView: Schema.Codec<UpdatedFileView> = Schema.Literals([
  "settings",
  "skill",
]);

export interface UpdatePullView {
  readonly file: UpdatedFileView;
  readonly pull_request: PullRequestRef;
  readonly queued: boolean;
  readonly note: string | null;
}
export const UpdatePullView: Schema.Codec<UpdatePullView> = Schema.Struct({
  file: UpdatedFileView,
  pull_request: PullRequestRef,
  queued: Schema.Boolean,
  note: Schema.NullOr(Schema.String),
});

export interface RepoUpdateView {
  readonly skipped: string | null;
  readonly pulls: ReadonlyArray<UpdatePullView>;
  readonly failed: string | null;
}
export const RepoUpdateView: Schema.Codec<RepoUpdateView> = Schema.Struct({
  skipped: Schema.NullOr(Schema.String),
  pulls: Schema.Array(UpdatePullView),
  failed: Schema.NullOr(Schema.String),
});

/** `SetRepo`. */
export const SetRepo = Schema.Struct({ enabled: optional(Schema.Boolean) });

/** `QueuePull`. */
export const QueuePull = Schema.Struct({ priority: optional(Schema.Boolean) });

/** `SetSecret`. */
export const SetSecret = Schema.Struct({ value: Schema.String });

/**
 * `HistoryQuery`, which the history and both stats routes read whole: the tool's arguments in
 * the order `list_history` offers them. A stats route's tool offers fewer (`unlisted`), and the
 * route refuses a bad value of the others as the Rust's does.
 */
export const HistoryQuery = {
  days: U32Param,
  repo: Schema.optionalKey(Schema.String),
  author: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(OutcomeView),
  before: Schema.optionalKey(I64Param),
  pr: Schema.optionalKey(U64Param),
};

const NoContent = HttpApiSchema.NoContent;

/** The queues, open PRs, events and history: what the dashboard's queue and history read. */
export class QueueGroup extends group(
  "queue",
  tool(
    HttpApiEndpoint.get("lanes", "/api/w/:id/lanes", {
      params: WorkspaceParams,
      query: { repo: Schema.optionalKey(Schema.String) },
      success: Schema.Array(LaneView),
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "list_queue",
      effect: "reads",
      description:
        "The queues, one per repo and branch PRs merge into, each in the order it takes them, with each PR's `stage` (`rebase`, `checks`, `review` or `lane`), what the queue is doing with its active PR as `step` (`rebasing`, `checks`, `fixing` or `merging`), and the `fixes` it has used of its `fix_budget`. A stack's `number` is its top PR and `stack_id` GitHub's id of the stack, which is no PR; it lists its PRs, bottom to top, in `stack`, each with its title, author, diff and checks; `hold.layer` is the one that holds it. Without a `repo`, those of the workspace's repos you can read: that needs a MergeLoop sign-in. A repo whose queue could not be read, or keeps failing, says why in `unavailable`; one with no `trunk` has no lane to show, and its PRs are unknown, not none.",
      args: { repo: "Only this repo's queues, as `owner/name`." },
    },
  ),
  tool(
    HttpApiEndpoint.get("openPulls", "/api/w/:id/pulls", {
      params: WorkspaceParams,
      query: {
        repo: Schema.optionalKey(Schema.String),
        author: Schema.optionalKey(Schema.String),
      },
      success: Schema.Array(OpenPullView),
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "list_open_pulls",
      effect: "reads",
      description:
        "The open PRs, from when they open, queued or not: drafts, PRs in review, and PRs in the queue, updated last first, up to 100 a repo. Each has its title, author, base branch, labels, `draft`, review decision, reviews, requested reviewers and checks, as GitHub has them now, and where the queue has it as `pull_status` says: `queue` (null when it is not queued, with its `state`, `stage` and a typed `hold`), and `ejected` when it last left the queue ejected and is not queued again. Read from GitHub as you. Without a `repo`, those of the workspace's repos the queue runs on that you can read: that needs a MergeLoop sign-in.",
      args: {
        repo: "Only this repo's, as `owner/name`: any repo the workspace reaches, whether its queue runs or not.",
        author: "Only this GitHub login's.",
      },
    },
  ),
  tool(
    HttpApiEndpoint.get("events", "/api/w/:id/events", {
      params: WorkspaceParams,
      query: { repo: Schema.String, pr: Schema.optionalKey(U64Param) },
      success: Schema.Array(EventView),
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "list_events",
      effect: "reads",
      description:
        "A repo's queue events, newest first, up to 200: what the queue did, and what its agent spent.",
      args: { repo: "The repo, as `owner/name`.", pr: "Only this PR's events." },
    },
  ),
  tool(
    HttpApiEndpoint.get("history", "/api/w/:id/history", {
      params: WorkspaceParams,
      query: HistoryQuery,
      success: ExitsPage,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "list_history",
      effect: "reads",
      description:
        "The PRs that left the queue in the repos you can read, newest first, 50 a page: merged, ejected, or removed. Needs a MergeLoop sign-in.",
      args: {
        days: "How many days back, from 1 to 365.",
        repo: "Only this repo's, as `owner/name`.",
        author: "Only this GitHub login's.",
        outcome: "Only the PRs that left this way.",
        before: "The `next` of the page before.",
        pr: "Only this PR of `repo`, from any time: `days` does not narrow it.",
      },
    },
  ),
  tool(
    HttpApiEndpoint.get("historyStats", "/api/w/:id/history/stats", {
      params: WorkspaceParams,
      query: HistoryQuery,
      success: HistoryStatsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "get_history_stats",
      effect: "reads",
      description:
        "The queue's numbers in the repos you can read, over a window and the window before: PRs merged, ejected and removed, time in the queue, time in each step, each developer's, and what the agents spent. Needs a MergeLoop sign-in.",
      args: {
        days: "How many days back, from 1 to 365.",
        repo: "Only this repo's, as `owner/name`.",
        author: "Only this GitHub login's.",
      },
      unlisted: ["outcome", "before", "pr"],
    },
  ),
) {}

/** The repos, and where a PR is. */
export class ReposGroup extends group(
  "repos",
  tool(
    HttpApiEndpoint.get("repos", "/api/w/:id/repos", {
      params: WorkspaceParams,
      success: Schema.Array(RepoView),
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "list_repos",
      effect: "reads",
      description:
        "The repos the workspace's installation reaches that you can read, and whether each queues: by its config file, or turned on or off. Needs a MergeLoop sign-in.",
    },
  ),
  tool(
    HttpApiEndpoint.put("setRepo", "/api/w/:id/repos/:owner/:name", {
      params: WorkspaceRepoParams,
      payload: SetRepo,
      success: NoContent,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "set_repo",
      effect: "writes",
      description:
        "Turns a repo's queue on or off, over what its config file says, or back to following the file. Needs admin access to the repo, with a MergeLoop sign-in or a GitHub token.",
      args: { enabled: "`true` on, `false` off. Without it, the repo follows its config file." },
    },
  ),
  tool(
    HttpApiEndpoint.get("pullStatus", "/api/w/:id/repos/:owner/:name/pulls/:number/status", {
      params: WorkspacePullParams,
      success: PullStatusView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "pull_status",
      effect: "reads",
      description:
        "Where a PR is, as `GET /api/v1/repos/{owner}/{name}/pulls/{number}` says it: whether the repo's queue runs (`mergeloop`, with `hold` when any PR queued there now goes on hold, and `missing_key` when the workspace has no model key for the agent's tasks), the PR's place in the queue (`queue`, null when it is not queued, with its `stage` and a typed `hold` while held), how it last left the queue (`merged` or `ejected`), its dashboard link (`url`), and its latest queue events, newest first. A `rerun-passed` event names each failed job that passed when the queue ran it again, with its failed attempt's page, and whether one of its steps failed (a test failure) or none did (an infrastructure failure, as a lost runner).",
    },
  ),
) {}

/** Queuing a PR, and taking it out. */
export class PullsGroup extends group(
  "pulls",
  tool(
    HttpApiEndpoint.put("queuePull", "/api/w/:id/repos/:owner/:name/pulls/:number/queue", {
      params: WorkspacePullParams,
      payload: QueuePull,
      success: QueuedView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "queue_pull",
      effect: "writes",
      description:
        "Queue a PR to merge: MergeLoop rebases it unless it can merge as it is with its checks passed, tests it, and merges it once its checks pass. On a queued PR, changes its priority only when `priority` is given. Refuses a PR that is merged or closed. Queuing one PR of a stack queues the whole stack. Returns `message`, which says when the PR goes on hold (as without a subscription), when the queue has yet to take the PR, or what the agent cannot do for want of a model key, and the repo's status (`mergeloop`) as `pull_status` reads it. Needs triage access to the repo.",
      args: {
        priority:
          "true puts it at the front of the queue, false takes it off the front. Left out, a queued PR keeps its priority and a new one has none.",
      },
    },
  ),
  tool(
    HttpApiEndpoint.delete("dequeuePull", "/api/w/:id/repos/:owner/:name/pulls/:number/queue", {
      params: WorkspacePullParams,
      success: NoContent,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "dequeue_pull",
      effect: "writes",
      description:
        "Take a PR, and its stack if it is in one, out of the queue. Cancels its run. Needs triage access to the repo.",
    },
  ),
) {}

/** A repo's settings and skill, the workspace's defaults, and its model keys. */
export class SettingsGroup extends group(
  "settings",
  tool(
    HttpApiEndpoint.get("repoConfig", "/api/w/:id/repos/:owner/:name/config", {
      params: WorkspaceRepoParams,
      success: RepoConfigView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "get_repo_config",
      effect: "reads",
      description:
        "A repo's queue settings, as its config file on the default branch sets them over the workspace's defaults, or as the open settings PR would. With those `defaults`, and the models and efforts to pick from. A setting equal to its default follows the workspace, unless `follows` is false: the file spells it out, so it stays put until the file is trimmed.",
    },
  ),
  tool(
    HttpApiEndpoint.put("proposeRepoConfig", "/api/w/:id/repos/:owner/:name/config", {
      params: WorkspaceRepoParams,
      payload: RepoSettingsIn,
      success: UpdatePullView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "propose_repo_config",
      effect: "writes",
      description:
        "Opens a PR that writes these settings to the repo's config file, or updates the one open, and queues it if the repo queues. The file keeps only what differs from the workspace's defaults, so the rest follows them. Returns the PR, with `queued` and a `note` when it is not. The queue uses the settings once it merges. Needs a MergeLoop sign-in, and push access to the repo.",
      body: {
        name: "settings",
        description: "Every setting, as `get_repo_config` returns them in `settings`.",
      },
    },
  ),
  tool(
    HttpApiEndpoint.get("repoSkill", "/api/w/:id/repos/:owner/:name/skill", {
      params: WorkspaceRepoParams,
      success: SkillView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "get_repo_skill",
      effect: "reads",
      description:
        "Whether the repo's copy of the `mergeloop` agent skill, on its default branch, is the one MergeLoop ships now: `current`, `outdated` (older, edited, or missing from one skills dir) or `missing`. With the paths an update writes, and the open PR that updates it.",
    },
  ),
  tool(
    HttpApiEndpoint.post("updateRepoSkill", "/api/w/:id/repos/:owner/:name/skill", {
      params: WorkspaceRepoParams,
      success: UpdatePullView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "update_repo_skill",
      effect: "writes",
      description:
        "Opens a PR that writes the current `mergeloop` agent skill over the repo's older copies, deletes its copies under the old `mergepatrol` name, or updates the one open, and queues it if the repo queues. Returns the PR, with `queued` and a `note` when it is not. Agents read it once it merges. Refused when the repo has the current skill already. Needs a MergeLoop sign-in, and push access to the repo.",
    },
  ),
  tool(
    HttpApiEndpoint.post("updateRepo", "/api/w/:id/repos/:owner/:name/update", {
      params: WorkspaceRepoParams,
      success: RepoUpdateView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "update_repo",
      effect: "writes",
      description:
        "Brings a queuing repo up to the latest settings and `mergeloop` agent skill: opens the PRs it needs, one for the config file in the shape MergeLoop writes now, which keeps only what differs from the workspace's defaults, and one for the skill, and queues them. Returns the PRs, each with `queued` and a `note` when it is not: an open config PR that changes the settings or would lose comments is left alone, and a new one that would drop the file's comments waits for a human. `failed` says why the skill's half failed, with the settings' PR still in `pulls`. `skipped` says why it left the repo alone: off, no config file, or one that does not parse. With neither, the repo was up to date. Safe to call again. Needs a MergeLoop sign-in, and push access to the repo.",
    },
  ),
  tool(
    HttpApiEndpoint.get("repoDefaults", "/api/w/:id/settings/repo-defaults", {
      params: WorkspaceParams,
      success: RepoDefaultsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "get_repo_defaults",
      effect: "reads",
      description:
        "What the workspace's repos follow where their config files say nothing: the trigger label, batch size, default model, effort, per-task models and CI fixes. An empty config file follows all of them. With the models and efforts to pick from. Needs a MergeLoop sign-in.",
    },
  ),
  tool(
    HttpApiEndpoint.put("setRepoDefaults", "/api/w/:id/settings/repo-defaults", {
      params: WorkspaceParams,
      payload: WorkspaceDefaultsIn,
      success: RepoDefaultsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "set_repo_defaults",
      effect: "writes",
      description:
        "Sets what the workspace's repos follow where their config files say nothing. It applies at once, with no PR, to every repo that follows it. Needs a MergeLoop sign-in: on a personal account, the account's own; on an organization, an owner's once it has approved MergeLoop reading its members, and until then anyone's who can read one of its repos MergeLoop is on.",
      body: {
        name: "defaults",
        description: "Every default, as `get_repo_defaults` returns them in `defaults`.",
      },
    },
  ),
  tool(
    HttpApiEndpoint.get("settings", "/api/w/:id/settings", {
      params: WorkspaceParams,
      success: SettingsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "get_settings",
      effect: "reads",
      description:
        "The workspace's model API keys and ChatGPT login: which are set, and when. Never the keys themselves. Needs a MergeLoop sign-in.",
    },
  ),
  tool(
    HttpApiEndpoint.put("setApiKey", "/api/w/:id/settings/api-keys/:provider", {
      params: { ...WorkspaceParams, provider: Segment },
      payload: SetSecret,
      success: SettingsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "set_api_key",
      effect: "writes",
      description:
        "Sets the workspace's API key for a model provider, once the provider takes it. Needs a MergeLoop sign-in: on a personal account, the account's own; on an organization, an owner's once it has approved MergeLoop reading its members, and until then anyone's who can read one of its repos MergeLoop is on.",
      args: { value: "The key." },
    },
  ),
  tool(
    HttpApiEndpoint.delete("deleteApiKey", "/api/w/:id/settings/api-keys/:provider", {
      params: { ...WorkspaceParams, provider: Segment },
      success: SettingsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "delete_api_key",
      effect: "destroys",
      description:
        "Removes the workspace's API key for a model provider. Needs a MergeLoop sign-in: on a personal account, the account's own; on an organization, an owner's once it has approved MergeLoop reading its members, and until then anyone's who can read one of its repos MergeLoop is on.",
    },
  ),
  tool(
    HttpApiEndpoint.post("startChatgptLogin", "/api/w/:id/settings/chatgpt", {
      params: WorkspaceParams,
      success: SettingsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "start_chatgpt_login",
      effect: "writes",
      description:
        "Starts a sign-in to a ChatGPT plan, for the workspace's Codex runs: returns a code, and the page where the user enters it. Then call `poll_chatgpt_login`. Needs a MergeLoop sign-in: on a personal account, the account's own; on an organization, an owner's once it has approved MergeLoop reading its members, and until then anyone's who can read one of its repos MergeLoop is on.",
    },
  ),
  tool(
    HttpApiEndpoint.delete("deleteChatgptLogin", "/api/w/:id/settings/chatgpt", {
      params: WorkspaceParams,
      success: SettingsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "delete_chatgpt_login",
      effect: "destroys",
      description:
        "Removes the workspace's ChatGPT login. Needs a MergeLoop sign-in: on a personal account, the account's own; on an organization, an owner's once it has approved MergeLoop reading its members, and until then anyone's who can read one of its repos MergeLoop is on.",
    },
  ),
  tool(
    HttpApiEndpoint.post("pollChatgptLogin", "/api/w/:id/settings/chatgpt/poll", {
      params: WorkspaceParams,
      success: SettingsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "poll_chatgpt_login",
      effect: "writes",
      description:
        "Asks once whether the user entered the ChatGPT code, and keeps the login once they have. Call it no more often than the sign-in's `interval_secs`. Needs a MergeLoop sign-in: on a personal account, the account's own; on an organization, an owner's once it has approved MergeLoop reading its members, and until then anyone's who can read one of its repos MergeLoop is on.",
    },
  ),
) {}
