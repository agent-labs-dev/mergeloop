// The jobs that change a unit's branches and publish the result: the Rust `Sandbox` trait
// (`queue.rs`, `trait Sandbox`), split in two. A step starts a job and returns; the job's result
// comes back later through `Queue.jobFinished`, which wakes the lane. A job that never reports
// counts as failed at its deadline.
import type { CheckFailure, Job, PrNumber } from "@mergeloop/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { NotPorted } from "./Seams.ts";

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
  readonly trunk: string;
  readonly trunkSha: string;
  /** `RepoSettings`, encoded. */
  readonly settings: unknown;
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

/** What a job reported: the `Event` the Rust method returned, or the error it failed with. */
export type JobResult =
  | { readonly kind: "event"; readonly event: Job.Event }
  | {
      readonly kind: "error";
      readonly reason: string;
      /** Set when the model provider would not run the agent: Rust's `AgentUnavailable`. */
      readonly agentUnavailable: string | null;
    };

/** The job could not be started: transient, as an executor that is down. */
export class SandboxError extends Schema.TaggedError<SandboxError>()("SandboxError", {
  reason: Schema.String,
}) {}

export class Sandbox extends Context.Service<
  Sandbox,
  {
    /**
     * Starts `job`, and returns once it runs, never once it is done: its result goes to
     * `Queue.jobFinished` with `job.id`, once. Idempotent by `job.id`: a start replayed after an
     * eviction attaches to the job already running, or already done, and starts nothing.
     *
     * Fails with `SandboxError` when the job cannot start for now (the executor down or at
     * capacity, the platform not starting it, a timeout): the job runs again, as on any failure
     * outside the PR, until `JOB_ERRORS_FOR`. Fails with `NotPorted` (feature `sandbox`) where the
     * deployment has no sandbox at all: the PR leaves once, told why, and nothing runs again.
     */
    readonly start: (job: SandboxJob) => Effect.Effect<void, SandboxError | NotPorted>;
  }
>()("@mergeloop/queue/Sandbox") {}
