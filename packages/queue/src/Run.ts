// A lane's run: what the Rust's `run_job` held in local variables for as long as it looped, kept
// as a `lane_runs` row so a job goes on in its phase after an eviction. Stored as JSON.
import { Job, Lane, type PrNumber, RepoConfig } from "@mergeloop/core";
import * as Schema from "effect/Schema";

/** What a run waits for before its next step. */
export type Waiting =
  /** Nothing: the next step goes on at once, as the Rust's loop does. */
  | { readonly kind: "none" }
  /** The next poll of the checks, `CHECKS_POLL` on, or sooner on a webhook. */
  | { readonly kind: "poll" }
  /**
   * The sandbox job `id`, committed with the step that decided it: once `started`, its result or
   * its deadline; before, the next step starts it.
   */
  | { readonly kind: "sandbox"; readonly id: string; readonly started: boolean }
  /** The merge saved in `lane.merging`, to ask GitHub for. */
  | { readonly kind: "mergeAsk" }
  /** GitHub's asynchronous merge `uuid`, asked for with `method`. */
  | {
      readonly kind: "mergeStatus";
      readonly uuid: string;
      readonly method: string;
      /** The method was chosen again after GitHub refused the first: Rust's second try. */
      readonly retried: boolean;
      /** When GitHub first answered `pending`: a merge pending past `MERGE_PENDING_FOR` fails. */
      readonly since: number;
    }
  /** The job failed past `JOB_ERRORS_FOR`: the PR is ejected for `reason`. */
  | { readonly kind: "eject"; readonly reason: Job.EjectReasonEncoded }
  /**
   * The job ended with its PRs leaving: their membership labels to write, then the lane lets
   * them go in the same commit. Each PR's head as it left, at which a PR GitHub keeps refusing
   * the labels of is parked. Since when it has been leaving: past `LEAVE_FOR`, it is parked.
   */
  | {
      readonly kind: "leave";
      readonly leave: Leave;
      readonly heads: ReadonlyArray<readonly [PrNumber, string]>;
      readonly since: number;
      /**
       * How many attempts failed. The first writes from what the deciding step saw; a later one
       * reads each PR first, as an attempt may have written part.
       */
      readonly tries: number;
    };

/** How a job's PRs leave the lane, with labels to write. */
export type Leave =
  /** The trigger label off, the failed label on. */
  | {
      readonly kind: "ejected";
      readonly reason: Job.EjectReasonEncoded;
      readonly heads: ReadonlyArray<string>;
    }
  /** A person took the label off a layer: off the rest. */
  | { readonly kind: "cancelled" };

/** The unit as the job started on it: its layers' heads then. */
export interface UnitRef {
  readonly number: PrNumber;
  readonly base: string;
  readonly stacked: boolean;
  readonly layers: ReadonlyArray<{ readonly number: PrNumber; readonly head: string }>;
}

/** What the job read of the repo as it started: the Rust's `LaneRead.snap`. */
export interface SnapRef {
  readonly trunkSha: string;
  readonly defaultBranch: string;
  readonly mergeMethod: string;
  readonly mergeMethods: ReadonlyArray<string>;
}

export interface JobRun {
  readonly kind: "job";
  /** Fixed as the run starts, so the ids of its sandbox jobs are the same for a replay. */
  readonly id: string;
  readonly unit: UnitRef;
  /** The repo's settings as the tick read them, encoded: Rust's `LaneRead.settings`. */
  readonly settings: unknown;
  readonly snap: SnapRef;
  readonly job: Job.JobEncoded;
  /** Each layer's head as published, bottom to top. Rust's `heads`. */
  readonly heads: ReadonlyArray<string>;
  /** The layer whose checks failed. Rust's `failing`. */
  readonly failing: number;
  /** Since when each (head, check) went unreported. Rust's `Unreported`. */
  readonly unreported: ReadonlyArray<readonly [string, string, number]>;
  /** Rust's `published_at`, in unix milliseconds. */
  readonly publishedAt: number;
  /** Rust's `may_skip_rebase` and `as_is`. */
  readonly maySkipRebase: boolean;
  readonly asIs: boolean;
  /** Rust's `agent`: whether the lane's job may run the agent. */
  readonly agent: boolean;
  /** How many sandbox jobs it started: the next job's id. */
  readonly jobs: number;
  /** Whether the job counted the fixes its PRs used before, as the Rust's `run_job` does first. */
  readonly fixesCounted: boolean;
  /** When the lane last synced while the job ran: Rust's `SyncWhileRunning`. */
  readonly syncedAt: number;
  readonly waiting: Waiting;
}

/** A merge a restart cut short that GitHub still has pending: Rust's `resume_merge`. */
export interface ResumeRun {
  readonly kind: "resume";
  readonly merge: typeof Lane.PendingMerge.Encoded;
  readonly uuid: string;
  readonly method: string;
  readonly retried: boolean;
  readonly since: number;
  readonly settings: unknown;
}

export type LaneRun = JobRun | ResumeRun;

export const encodeJob = Schema.encodeSync(Job.Job);
export const decodeJob = Schema.decodeSync(Job.Job);
export const encodeReason = Schema.encodeSync(Job.EjectReason);
export const decodeReason = Schema.decodeSync(Job.EjectReason);
export const encodeSettings = Schema.encodeSync(RepoConfig.RepoSettings);
export const decodeSettings = Schema.decodeUnknownSync(RepoConfig.RepoSettings);
export const encodeMerge = Schema.encodeSync(Lane.PendingMerge);
export const decodeMerge = Schema.decodeSync(Lane.PendingMerge);
