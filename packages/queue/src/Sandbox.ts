// The jobs that change a unit's branches and publish the result: the Rust `Sandbox` trait
// (`queue.rs`, `trait Sandbox`), split in two. A step starts a job and returns; the job's result
// comes back later through `Queue.jobFinished`, which wakes the lane. A job that never reports
// counts as failed at its deadline.
import type { CheckFailure, Job, PrNumber } from "@mergeloop/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { BillingUnavailable, NotPorted } from "./Seams.ts";

/** A layer of the unit as the job reads it: its PR, branch and head. */
export interface LayerSpec {
  readonly number: PrNumber;
  readonly headRefName: string;
  readonly headRefOid: string;
  /**
   * A fork PR's: its head is its pull ref, `refs/pull/{number}/head`, and its job gets no agent; a
   * conflict fails the job.
   */
  readonly isCrossRepository: boolean;
}

/**
 * What the Rust passes as `LaneRead` and `Unit`: the repo, the lane's trunk and its head, the
 * repo's settings as their JSON, and the unit's layers, bottom to top.
 */
export interface JobContext {
  readonly repo: string;
  /** Whether the repo is private, as the run read it: what billing counts its runs by. */
  readonly private?: boolean;
  readonly trunk: string;
  readonly trunkSha: string;
  /** `RepoSettings`, encoded. */
  readonly settings: unknown;
  /**
   * The repo's merge method and the methods it allows, as the run read the repo: what a rebase
   * job reads, with the trunk's rules, to know whether it may merge the trunk in instead
   * (the Rust's `merge_method`).
   */
  readonly mergeMethod: string;
  readonly mergeMethods: ReadonlyArray<string>;
  readonly number: PrNumber;
  readonly base: string;
  readonly stacked: boolean;
  readonly layers: ReadonlyArray<LayerSpec>;
}

/** What a job does: one of the Rust trait's methods, with its arguments. */
export type Task =
  /**
   * Rebases the unit onto the trunk, a stack layer by layer: `Rebased` with the new head of the
   * top layer, or why it could not. `leave` stops at a conflict, `RebaseConflict`; `resolve` has
   * the agent resolve it: Rust's `Conflicts`.
   */
  | { readonly task: "rebase"; readonly conflicts: "resolve" | "leave" }
  /**
   * Commits a fix for `failures` on top of `head`, the head of layer `layer`, which sits on
   * `base`; the layers above are rebased onto it. `Fixed` with the new head of the top layer,
   * `Rebased` for a bottom layer behind the trunk, or why it could not.
   */
  | {
      readonly task: "fix";
      readonly layer: number;
      readonly head: string;
      readonly base: string;
      readonly failures: ReadonlyArray<CheckFailure>;
    }
  /** Runs the checks of layer `layer` again on a new commit of `head`'s files: `Fixed`. */
  | { readonly task: "recheck"; readonly layer: number; readonly head: string };

export type SandboxJob = JobContext & Task & { readonly id: string };

/**
 * Whether `job` is a re-check that is only its commit: one PR's, or a stack's top layer's, with no
 * layer above to go onto it. It asks the runner for no run, so it is never counted.
 */
export const commitOnly = (job: SandboxJob): boolean =>
  job.task === "recheck" && job.layer === job.layers.length - 1;

/** What a job reported: the `Event` the Rust method returned, or the error it failed with. */
export type JobResult =
  | { readonly kind: "event"; readonly event: Job.Event }
  | {
      readonly kind: "error";
      readonly reason: string;
      /** Set when the model provider would not run the agent: Rust's `AgentUnavailable`. */
      readonly agentUnavailable: string | null;
      /** A stack's run's: the layers' branch heads it read as it began, bottom to top. */
      readonly heads?: ReadonlyArray<string>;
    };

/** The job could not be started: transient, as an executor that is down. */
export class SandboxError extends Schema.TaggedError<SandboxError>()("SandboxError", {
  reason: Schema.String,
}) {}

/**
 * The sandbox has not yet said whether it takes the job: it may still, or may not. The same job is
 * started again, by its id, at the lane's next poll, and its run goes on meanwhile: neither a
 * failure of the job nor a start.
 */
export class SandboxNotYet extends Schema.TaggedError<SandboxNotYet>()("SandboxNotYet", {
  reason: Schema.String,
}) {}

export class Sandbox extends Context.Service<
  Sandbox,
  {
    /**
     * Starts `job`, and returns once it runs, never once it is done: its result goes to
     * `Queue.jobFinished` with `job.id`, once. Or answers it at once, with its result, where the
     * job needs no run of its own (a re-check's commit, a fix with no key for its agent): then
     * nothing goes to `Queue.jobFinished`. Idempotent by `job.id`: a start replayed after an
     * eviction attaches to the job already running, or already done, and starts nothing.
     *
     * Fails with `SandboxError` when the job cannot start for now (the executor down or at
     * capacity, the platform not starting it, a timeout): the job runs again, as on any failure
     * outside the PR, until `JOB_ERRORS_FOR`. Fails with `NotPorted` (feature `sandbox`) where the
     * deployment has no sandbox at all: the PR leaves once, told why, and nothing runs again.
     * Fails with `SandboxNotYet` while the sandbox has yet to say whether it takes the job: the
     * same job is started again at the next poll, until its deadline.
     *
     * The sandbox reports each run it asks of its runner to billing, counted just before it is
     * asked, and taken back if its agent was not run. A count it could not make fails the start
     * with `BillingUnavailable`, and asks nothing.
     */
    readonly start: (
      job: SandboxJob,
    ) => Effect.Effect<
      JobResult | undefined,
      SandboxError | SandboxNotYet | NotPorted | BillingUnavailable
    >;
    /**
     * Asks that job `id`, which its run no longer waits for, stop: its run ended (its enqueue
     * ended, it was ejected, it left) with the job outstanding. Once its step has committed, so a
     * job is cancelled only for an ending that stands. Best effort, never failing: a job asked in
     * vain runs to its end, and its result, which the run's ending already replaced, changes
     * nothing. A job already done, or never started, is no matter.
     */
    readonly cancel: (id: string) => Effect.Effect<void>;
    /**
     * Job `id` is about to end: what was asked for it that no runner holds is settled first. Stops
     * nothing, and never fails: what it cannot settle stays as it is, and the job ends all the same.
     */
    readonly ending: (id: string) => Effect.Effect<void>;
    /**
     * Asks that job `id` stop, as `cancel` does: whether the sandbox took the ask. One not taken
     * is asked again. None: `cancel` is asked, and taken as taken.
     */
    readonly stop?: (id: string) => Effect.Effect<boolean>;
    /**
     * Whether job `id`'s run is still before its publish, where a stop ends it with nothing
     * pushed: a push to its PR stops it only then, as the Rust's stopped only a job still running.
     * One past it says what it did. None: taken as before it.
     */
    readonly stoppable?: (id: string) => Effect.Effect<boolean>;
    /**
     * How long, from its record, a job may take to report as this sandbox runs it, in ms: the
     * queue waits at least as long before it takes the job for lost. None: the queue's own
     * `jobTimeout` bounds it. A sandbox that runs a job a second time (a merge, after a rebase
     * that ran out of time) gives it more time by `Queue.jobExtended`.
     */
    readonly waitsMs?: number;
  }
>()("@mergeloop/queue/Sandbox") {}
