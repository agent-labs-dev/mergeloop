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
  | {
      readonly kind: "sandbox";
      readonly id: string;
      readonly started: boolean;
      /**
       * Its start was answered "not yet" (the sandbox may hold it): at its deadline the PR is
       * ejected, never run again for another.
       */
      readonly notYet?: boolean;
      /**
       * Its PR was pushed past the heads it runs on, as the Rust's `JobSlots` stops a job: its stop
       * is to be asked (`asking`), until the sandbox takes it (`taken`). Its result, once it comes,
       * says what it did; one the stop ended starts the unit over on the new heads.
       */
      readonly stopping?: "asking" | "taken";
    }
  /**
   * The merge saved in `lane.merging`, to ask GitHub for; `waited`, the heads it waits at for the
   * review's rows to commit, if it does. Any other wait forgets them.
   */
  | { readonly kind: "mergeAsk"; readonly waited?: string }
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
  | { readonly kind: "eject"; readonly reason: Job.EjectReasonEncoded };

/** The unit as the job started on it: its layers' heads then. */
export interface UnitRef {
  readonly number: PrNumber;
  readonly base: string;
  readonly stacked: boolean;
  /** Each layer: its head then, and where its head is read, as Rust's `pr_head` reads it. */
  readonly layers: ReadonlyArray<{
    readonly number: PrNumber;
    readonly head: string;
    readonly headRefName: string;
    readonly isCrossRepository: boolean;
  }>;
}

/** What the job read of the repo as it started: the Rust's `LaneRead.snap`. */
export interface SnapRef {
  readonly trunkSha: string;
  readonly defaultBranch: string;
  readonly mergeMethod: string;
  readonly mergeMethods: ReadonlyArray<string>;
  /**
   * Whether the repo was private as the run started: whether its jobs count toward a public
   * workspace's fair use. The merge's gate reads it afresh (`mayMerge`).
   */
  readonly private: boolean;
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
  /**
   * An ejection whose labels are being written, kept before the first: its reason and the heads
   * judged. A step cut once the trigger label is off finds the PR without it, each layer with
   * the failed label, and ends as this ejection. Gone with the run's next save.
   */
  readonly ejecting?: {
    readonly reason: Job.EjectReasonEncoded;
    readonly heads: ReadonlyArray<string>;
  };
  /**
   * How many times the job asked again after GitHub refused its merge while behind its own state
   * (a required check that read passed, a base or head modified): `CHECK_REFUSALS` bounds them
   * outright, whatever its heads do.
   */
  readonly checkRefusals?: number;
  /**
   * The job's ask of GitHub Actions to run the failed jobs of `head` again, in the `Rerunning`
   * phase, committed before GitHub hears it: when, and whether GitHub answered. From then it waits,
   * at most `RERUN_STARTS_WITHIN`, for their checks to show them running.
   */
  readonly rerunAsked?: { readonly at: number; readonly head: string; readonly answered: boolean };
  /** Whether "Rebasing onto" was said of the rebase the lane is on: said once, not at each start. */
  readonly rebaseSaid?: boolean;
  /** Whether the job counted the fixes its PRs used before, as the Rust's `run_job` does first. */
  readonly fixesCounted: boolean;
  /** When the lane last synced while the job ran: Rust's `SyncWhileRunning`. */
  readonly syncedAt: number;
  readonly waiting: Waiting;
  readonly enqueues: Enqueues;
}

/**
 * The enqueue a run acts for, each of its PRs': the seq of the PR's `enqueued` event standing at
 * the commit that starts the run, which `Pending.commit` writes in place of `null`. It stays
 * `null` for a PR with no enqueue open then: none on record, or its last one already ended (a
 * layer that left a stack keeps its entry, and joins no enqueue anew). A step finds the run
 * retired once any of them has an exit it did not record (`retired`).
 */
export type Enqueues = ReadonlyArray<readonly [PrNumber, number | null]>;

/** A run's enqueues, before the commit that starts it resolves them. */
export const enqueuesOf = (prs: ReadonlyArray<PrNumber>): Enqueues => prs.map((n) => [n, null]);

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
