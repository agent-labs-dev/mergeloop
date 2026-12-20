// What a requester shares with the queue's job: how it is read, how long the queue waits for it,
// and where a delivered attempt goes besides the queue. The one-PR adapter (`adapter.ts`) and a
// stack's run (`stackRun.ts`) both take them.
import type { Metered } from "@mergeloop/core";
import type { JobEvent } from "@mergeloop/protocol";
import type { SandboxJob } from "@mergeloop/queue";
import { JobRunner, Runner } from "@mergeloop/sandbox";
import type * as Effect from "effect/Effect";

/** What an attempt spent, as the requester writes it to history: once per attempt. */
export interface Spent {
  /**
   * Its run's key (`runKeyOf`), as billing counts the run: what billing reads its record by, to
   * know whether the provider ran the run's agent.
   */
  readonly jobKey: string;
  /** The queue job's own numbering of its requests' attempts (`rowAttempt`); a review's, the runner's. */
  readonly attempt: number;
  readonly pr: number;
  readonly task: "rebase" | "fix" | "review";
  readonly effort: string;
  readonly metered: Metered.Summary;
  readonly events: ReadonlyArray<JobEvent>;
}

/** Where a delivered attempt goes besides the queue: the PR's history. */
export interface History {
  /** Records `events` on PR `pr`, once for `key`. */
  readonly record: (
    pr: number,
    events: ReadonlyArray<JobEvent>,
    key: string,
  ) => Effect.Effect<void, unknown>;
  readonly spent: (spent: Spent) => Effect.Effect<void, unknown>;
}

/**
 * Fair use, as the requester asks runs of its runner: the Rust's `counted`, per run. The queue
 * decides who may run; this only reports the runs asked. Bound by the server to the billing service
 * the queue's `Billing` reads.
 */
export interface RunCounts {
  /**
   * A run is to be asked of the runner, by its key: counted once, however often the same run is
   * asked. Told just before the ask; one that fails asks nothing.
   */
  readonly counted: (run: string, isPrivate: boolean) => Effect.Effect<void, unknown>;
  /**
   * The run's own count taken back, no other's: `not run`, its agent the provider would not run,
   * as the proxy's record of it must show; `refused`, its start the runner refused for now, by the
   * runner's own answer to the ask just made, never a job's word or a delivery's; `not held`, the
   * runner holding none of the job's runs as a start of it asks nothing more, or is not taken, so
   * an earlier ask's count, its answer lost, leaves no run. A `not run` is
   * asked only after the run's spend is written (`History.spent`), which must have committed it
   * where billing reads it, as that record is the take-back's evidence.
   */
  readonly takenBack: (
    run: string,
    isPrivate: boolean,
    why: "not run" | "refused" | "not held",
  ) => Effect.Effect<void, unknown>;
}

/** A queue job, as the queue holds it. */
export interface QueueJob {
  readonly id: string;
  readonly spec: SandboxJob;
  /** It has no result yet. */
  readonly open: boolean;
  /** When the queue recorded it, in unix milliseconds. */
  readonly startedAt: number;
  /** When the queue takes it for lost, in unix milliseconds, as its record has it now. */
  readonly deadline: number;
  /**
   * The request its runner was last asked, by its requester's id, as its row records before the
   * ask is sent: none while none may have reached the runner.
   */
  readonly asked?: string;
}

/**
 * How long the queue waits for a request it started, from the job's record: the runner's whole
 * allowance for a job (`JOB_CEILING_MS`) and a margin for its stopping and its delivery's first
 * tries. A rebase that ran out of time and is asked again as a merge, a second runner job, gives
 * its queue job until `mergeWaitsUntil`.
 */
export const DELIVERY_MARGIN_MS = 10 * 60_000;
export const JOB_WAIT_MS = Runner.JOB_CEILING_MS + DELIVERY_MARGIN_MS;

/**
 * How long the queue waits for a rebase asked again as a merge: as long again as it waited for the
 * rebase, from the job's record. The merge is asked before the queue's wait for the rebase ends,
 * or the job is closed and no merge is asked, so this covers the latest the merge can need. The
 * same however often it is written: a delivery taken again extends to the same deadline.
 */
export const mergeWaitsUntil = (job: QueueJob): number => job.startedAt + 2 * JOB_WAIT_MS;

/** The digest the runner keys a request's job by, as a requester computes it. */
export const digestOf = JobRunner.digestOf;
