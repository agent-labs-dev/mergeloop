// What the loop reads from `Ctx` (`crates/mergepatrol/src/queue.rs`) besides GitHub, the store
// and the sandbox. The settings it inherits and the status it reports are real. The rest are the
// smallest seam the loop calls, with a layer that does what the Rust does with the feature off.
import { type Hold, type Lane, type PrNumber, RepoConfig, ReviewSettings } from "@mergeloop/core";
import type {
  Checks,
  GitHub,
  GitHubError,
  GitHubRateLimited,
  PullRequest,
} from "@mergeloop/github";
import type { QueueStore, RepoStore, StoreError } from "@mergeloop/store";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Passed } from "./Flakes.ts";
import type { Beside, PrepAsk, PrepRead } from "./Prep.ts";
import type { Sandbox } from "./Sandbox.ts";
import type { Pending } from "./Step.ts";

/**
 * A path of the Rust loop this slice has not ported: a step that reaches one fails with this,
 * rather than doing nothing. `feature` names what is missing, as `batches` or `fixes`.
 */
export class NotPorted extends Schema.TaggedError<NotPorted>()("NotPorted", {
  feature: Schema.String,
  where: Schema.String,
}) {
  override get message(): string {
    return `not ported yet: ${this.feature} (${this.where})`;
  }
}

/**
 * The billing gate could not read the plan (its store down): the trunk's tick fails for now, and
 * runs again at the next poll. Nothing is held under a reason it could not read, nothing merges.
 */
export class BillingUnavailable extends Schema.TaggedError<BillingUnavailable>()(
  "BillingUnavailable",
  { reason: Schema.String },
) {
  override get message(): string {
    return `the plan could not be read: ${this.reason}`;
  }
}

/**
 * Whether `e` is a `BillingUnavailable`: this one, or a billing service's own, which is another
 * class under the same tag. Read by its tag, never by its class.
 */
export const isBillingUnavailable = (
  e: unknown,
): e is { readonly _tag: "BillingUnavailable"; readonly reason: string } =>
  typeof e === "object" &&
  e !== null &&
  (e as { readonly _tag?: unknown })._tag === "BillingUnavailable";

/** An enqueue as billing counts it: each once, however often a replay tells it. */
export interface QueuedKey {
  /** `owner/name`. */
  readonly repo: string;
  /** The unit's own number: a PR's, or its stack's. */
  readonly pr: PrNumber;
  /**
   * Which enqueue of the unit it is: `enqueue <n>`, one more than the unit's enqueues committed,
   * which the commit recording this one raises. Nothing that can move between a count and its
   * replay is in the key: the same for a tick replayed after a crash or tried again, whatever was
   * pushed or restacked between; another for each enqueue after, however close in time.
   */
  readonly enqueue: string;
}

/** How the queue runs: Rust's `Config`, as far as the loop reads it. */
export class QueueConfig extends Context.Service<
  QueueConfig,
  {
    /** How long between two ticks with nothing to tell of a change: Rust's `config.poll`. */
    readonly poll: Duration.Duration;
    /** How long a sandbox job may run before it counts as failed. */
    readonly jobTimeout: Duration.Duration;
    /**
     * What one alarm does at most: steps, and GitHub calls, a Worker invocation's subrequests
     * being about 1,000. What is left stays due, for the next alarm at once.
     */
    readonly stepBudget: number;
    readonly callBudget: number;
    /** The GitHub writes one alarm makes at most, across all its deliveries. The rest stay due. */
    readonly writeBudget: number;
    /**
     * Whether GitHub delivers webhooks to this MergeLoop, as Rust's `webhooks` reads it: with a
     * secret, and to https. Without, no fork PR is queued, runs or merges.
     */
    readonly webhooks: boolean;
  }
>()("@mergeloop/queue/QueueConfig") {
  static readonly layer = (config: Partial<QueueConfig["Service"]> = {}) =>
    Layer.succeed(
      QueueConfig,
      QueueConfig.of({
        poll: config.poll ?? Duration.minutes(1),
        jobTimeout: config.jobTimeout ?? Duration.minutes(40),
        stepBudget: config.stepBudget ?? 64,
        callBudget: config.callBudget ?? 800,
        writeBudget: config.writeBudget ?? 50,
        webhooks: config.webhooks ?? false,
      }),
    );
}

/** The repo's settings before its config file: Rust's `store.inherited(installation, repo_defaults)`. */
export class Workspace extends Context.Service<
  Workspace,
  {
    /** The instance's defaults with the workspace's over them. */
    readonly inherited: Effect.Effect<RepoConfig.RepoSettings, StoreError>;
  }
>()("@mergeloop/queue/Workspace") {
  static readonly layer = (settings: RepoConfig.RepoSettings) =>
    Layer.succeed(Workspace, Workspace.of({ inherited: Effect.succeed(settings) }));
}

/**
 * What the dashboard shows of the repo before any PR is queued. Written at once, not through the
 * step's commit, as the Rust's `set_config_error` is: it is the config file's state as last read,
 * idempotent and outside the queue's state, so a step that fails after it or runs again leaves it
 * true. It is cleared before the snapshot is read, so a read that fails after leaves no stale error.
 */
export class RepoStatus extends Context.Service<
  RepoStatus,
  {
    /** Why the config file does not parse, or `None` once it does: Rust's `set_config_error`. */
    readonly setConfigError: (error: Option.Option<string>) => Effect.Effect<void, StoreError>;
  }
>()("@mergeloop/queue/RepoStatus") {
  /** Nothing to show it on. */
  static readonly off = Layer.succeed(
    RepoStatus,
    RepoStatus.of({ setConfigError: () => Effect.void }),
  );
}

/** The plan's limits on a hosted MergeLoop: Rust's `ctx.billing`. */
export class Billing extends Context.Service<
  Billing,
  {
    /**
     * Why every waiting PR of the repo is held, with the comment that says so: Rust's
     * `Billing::gate`, which the sync asks. `NotPorted` where the deployment bills and cannot
     * check the plan: the unit leaves once, at the sync, before a merge, or at a merge resumed.
     * `BillingUnavailable` where the plan cannot be read now.
     */
    readonly gate: (
      isPrivate: boolean,
    ) => Effect.Effect<
      Option.Option<{ readonly reason: Hold.Hold; readonly comment: string }>,
      NotPorted | BillingUnavailable
    >;
    /**
     * A PR by `authors` joined the queue: Rust's `Billing::queued`. A tick replayed tells it again
     * with the same `key`: counted once.
     */
    readonly queued: (
      isPrivate: boolean,
      authors: ReadonlyArray<string>,
      key: QueuedKey,
    ) => Effect.Effect<void, BillingUnavailable>;
    /**
     * A run asked of the sandbox's runner, by its key (its job's id and the run's own name): the
     * Rust's `counted`, once per run, however often the same run is asked. The loop never tells
     * it: the sandbox does, where it asks for the run (the requester's `RunCounts`, bound here).
     */
    readonly jobStarted: (
      isPrivate: boolean,
      jobId: string,
    ) => Effect.Effect<void, BillingUnavailable>;
    /**
     * A run did no work, by its key: its agent the model provider would not run, as the proxy's
     * record of it says. Its own count is taken back, as the Rust's `job_not_run`, no other run's.
     * Told by the sandbox as the run's result is delivered, never by the loop.
     */
    readonly jobEnded: (
      isPrivate: boolean,
      jobId: string,
    ) => Effect.Effect<void, BillingUnavailable>;
    /**
     * A run its runner refused to start for now: its count taken back, on the runner's answer, no
     * other run's. Told by the sandbox, never by the loop.
     */
    readonly jobRefused: (
      isPrivate: boolean,
      jobId: string,
    ) => Effect.Effect<void, BillingUnavailable>;
  }
>()("@mergeloop/queue/Billing") {
  /** Self-hosted, `billing: None`: nothing is held or counted. */
  static readonly off = Layer.succeed(
    Billing,
    Billing.of({
      gate: () => Effect.succeedNone,
      queued: () => Effect.void,
      jobStarted: () => Effect.void,
      jobEnded: () => Effect.void,
      jobRefused: () => Effect.void,
    }),
  );
}

/** Rust's `ctx.analytics`: queue events and exits counted for the product's analytics. */
export class Analytics extends Context.Service<
  Analytics,
  {
    readonly queueEvent: (pr: PrNumber, kind: string) => Effect.Effect<void>;
    readonly queueExit: (
      pr: PrNumber,
      outcome: string,
      reason: Option.Option<string>,
    ) => Effect.Effect<void>;
  }
>()("@mergeloop/queue/Analytics") {
  /** No analytics key: nothing is sent. */
  static readonly off = Layer.succeed(
    Analytics,
    Analytics.of({ queueEvent: () => Effect.void, queueExit: () => Effect.void }),
  );
}

/**
 * The review gate could not read the repo's reviews (its store down): the step fails for now and
 * runs again at the next poll, as billing's `BillingUnavailable`. Nothing is held under a review
 * it could not read, nothing merges, and the PR's failures do not count it.
 */
export class ReviewUnavailable extends Schema.TaggedError<ReviewUnavailable>()(
  "ReviewUnavailable",
  { reason: Schema.String },
) {
  override get message(): string {
    return `the reviews could not be read: ${this.reason}`;
  }
}

/**
 * What a step lets the review gate write, all of it its own: committed with the step's own writes
 * or not at all. Each write is of the gate's decision for a PR, and the step keeps the rule: at
 * commit, the gate's writes for a PR (its rows, its events, what GitHub is shown after) are those
 * of the last decision the step made for that PR, none of an earlier one; what GitHub is shown of
 * a PR is the last thing filed about it; and GitHub is shown nothing before the commit, nor of a
 * PR the step refused or ended, but what the step shows for a merge whose PRs have no rows to
 * commit (`Pending.showNow`).
 */
export interface GateStep {
  /**
   * Starts the decision `key` for PR `pr`: whatever an earlier decision for `pr` wrote in this step
   * is discarded. False when `pr`'s decision is `key` already: it stands, and is not made again.
   */
  readonly decide: (pr: PrNumber, key: string) => boolean;
  /** An event of `pr`'s decision, as the Rust's `record` writes it. */
  readonly record: (pr: PrNumber, kind: string, message: string) => void;
  /** A write of the reviews' rows for `pr`'s decision, made inside the step's transaction. */
  readonly writeRows: (pr: PrNumber, write: Effect.Effect<void, StoreError>) => void;
  /**
   * What GitHub is to be shown of PRs `prs` once the step has committed: it replaces whatever was
   * filed about any of them, and a later decision for any of them discards it. Never made for a
   * step that failed, nor for a PR the step refused, ejected, let go or merged. One cut short after
   * the commit is the gate's to file again at its next ask. GitHub's rate limit met there is kept,
   * as the step's.
   */
  readonly afterCommit: (
    prs: ReadonlyArray<PrNumber>,
    write: Effect.Effect<void, GitHubRateLimited, GitHub>,
  ) => void;
}

/**
 * The agent's review, the queue's first gate: the Rust's `review_hold` and `pass_review`, with the
 * review settings the Rust's `read_repo` makes of the workspace's and the repo's `settings`. The
 * gate wakes its own worker for a review it starts, once the step has committed it.
 */
export class ReviewGate extends Context.Service<
  ReviewGate,
  {
    /**
     * What the review holds the unit for, each layer with its head and unresolved threads, bottom
     * to top; the bottom layer's changes start at `trunk`. Where a review ran and nothing holds,
     * the gate shows it on GitHub (the Rust's `pass_review`) for `layers`, the PRs as the step
     * read them, from this same answer. It writes through `step`, and calls GitHub as the step
     * does, each call counted. `NotPorted` where the review is on and the deployment cannot run
     * it: the unit leaves once.
     */
    readonly hold: (
      settings: RepoConfig.RepoSettings,
      stacked: boolean,
      heads: ReadonlyArray<readonly [PrNumber, string, number]>,
      trunk: string,
      step: GateStep,
      layers: ReadonlyArray<PullRequest.PullRequest>,
    ) => Effect.Effect<
      Option.Option<Hold.Hold>,
      NotPorted | ReviewUnavailable | GitHubRateLimited,
      GitHub
    >;
  }
>()("@mergeloop/queue/ReviewGate") {
  /** `review.enabled = false`: no review holds a PR, and MergeLoop approves none. */
  static readonly off = Layer.succeed(
    ReviewGate,
    ReviewGate.of({ hold: () => Effect.succeedNone }),
  );
}

/** Getting a PR ready off the lane: Rust's `ctx.prep` and `prep::hold` (`Prep.ts`). */
export class Prep extends Context.Service<
  Prep,
  {
    /** What getting ready holds and knows, read once for a lane's sync. */
    readonly read: (p: Pending) => Effect.Effect<PrepRead, StoreError, QueueStore>;
    /** Why the unit waits off the lane, asking for what it needs. */
    readonly hold: (
      ask: PrepAsk,
    ) => Effect.Effect<Option.Option<Hold.Hold>, GitHubError | NotPorted, GitHub>;
    /**
     * Whether the unit's agent work is for getting ready to do, not for its job in the lane: never
     * a fork's, nor one getting ready left to the lane at that head.
     */
    readonly takesAgentWork: (
      p: Pending,
      number: PrNumber,
      head: string,
      fork: boolean,
    ) => Effect.Effect<boolean, StoreError, QueueStore>;
    /**
     * The lane's job found a conflict on the unit's `head`, the head its rebase judged, which
     * GitHub may not show yet: kept with the step.
     */
    readonly conflicted: (p: Pending, number: PrNumber, head: string) => Effect.Effect<void>;
    /**
     * A step of the jobs beside the lane of a trunk, after the tick's: what was asked starts, and
     * what ended is taken. Whether a job ended, for the tick to go on at once.
     */
    readonly beside: (
      b: Beside,
    ) => Effect.Effect<
      boolean,
      GitHubError | StoreError,
      Analytics | GitHub | QueueStore | RepoStore | Sandbox | QueueConfig
    >;
  }
>()("@mergeloop/queue/Prep") {
  /** `config.prep = false`: nothing waits off the lane, and the lane's job runs the agent. */
  static readonly off = Layer.succeed(
    Prep,
    Prep.of({
      read: () => Effect.succeed({ held: new Map(), marks: new Map() }),
      hold: () => Effect.succeedNone,
      takesAgentWork: () => Effect.succeed(false),
      conflicted: () => Effect.void,
      beside: () => Effect.succeed(false),
    }),
  );
}

/** The failed jobs the queue ran again, for the comment a PR merges with: Rust's `ctx.flakes`. */
export class Flakes extends Context.Service<
  Flakes,
  {
    /** What passing showed of the PR's flaky jobs, for its merge comment. */
    readonly notes: (trunk: string, number: PrNumber) => Effect.Effect<Option.Option<string>>;
    /** GitHub Actions ran `jobs` of the PRs `prs` again on `sha`. */
    readonly ranAgain: (
      trunk: string,
      prs: ReadonlyArray<PrNumber>,
      sha: string,
      jobs: ReadonlyArray<Checks.FailedJob>,
    ) => Effect.Effect<void>;
    /** `sha`'s checks passed: what ran again on it, noted on its PRs. Kept until `reported`. */
    readonly reportPassed: (trunk: string, sha: string) => Effect.Effect<Option.Option<Passed>>;
    /** What ran again on `sha` was reported, its history kept: forgotten. */
    readonly reported: (trunk: string, sha: string) => Effect.Effect<void>;
    /** The PRs left the queue. */
    readonly forget: (trunk: string, prs: ReadonlyArray<PrNumber>) => Effect.Effect<void>;
    /** GitHub refused to run PR `number`'s failed jobs again on `sha`. */
    readonly refusedRerun: (trunk: string, number: PrNumber, sha: string) => Effect.Effect<void>;
    /** Whether GitHub refused to run PR `number`'s failed jobs again on `sha`: not asked again. */
    readonly rerunRefused: (trunk: string, number: PrNumber, sha: string) => Effect.Effect<boolean>;
  }
>()("@mergeloop/queue/Flakes") {
  /** Nothing kept: no notes, and no refusal remembered. */
  static readonly off = Layer.succeed(
    Flakes,
    Flakes.of({
      notes: () => Effect.succeedNone,
      ranAgain: () => Effect.void,
      reportPassed: () => Effect.succeedNone,
      reported: () => Effect.void,
      forget: () => Effect.void,
      refusedRerun: () => Effect.void,
      rerunRefused: () => Effect.succeed(false),
    }),
  );
}

/** The developer behind a PR the build lane opened: Rust's `Builders`. */
export class Builders extends Context.Service<
  Builders,
  {
    /** The PR's summary, as its builder's if the build lane opened it. */
    readonly summary: (number: PrNumber, summary: Lane.PrSummary) => Effect.Effect<Lane.PrSummary>;
  }
>()("@mergeloop/queue/Builders") {
  /** No build lane: each summary as GitHub has it. */
  static readonly off = Layer.succeed(
    Builders,
    Builders.of({ summary: (_, summary) => Effect.succeed(summary) }),
  );
}

/** The seams whose feature this slice leaves off, as the Rust runs with it off. */
export const FeaturesOff = Layer.mergeAll(
  RepoStatus.off,
  Billing.off,
  Analytics.off,
  ReviewGate.off,
  Prep.off,
  Flakes.off,
  Builders.off,
);

/** The instance's defaults, as the Rust's tests set `Config.repo_defaults`. */
export const defaultSettings = (label = RepoConfig.DEFAULT_LABEL): RepoConfig.RepoSettings => ({
  label,
  batch_size: 1,
  agent: {
    provider: "anthropic",
    model: "m",
    effort: "medium",
    overrides: RepoConfig.NO_MODEL_OVERRIDES,
  },
  verify: [],
  fix_ci: RepoConfig.FIX_CI_DEFAULT,
  branches: [],
  review: ReviewSettings.NO_OVERRIDES,
});
