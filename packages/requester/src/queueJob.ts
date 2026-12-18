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
  /** Its queue job's id, as billing counts the job, whichever of its requests ran. */
  readonly jobKey: string;
  /** The queue job's own numbering of its requests' attempts (`rowAttempt`). */
  readonly attempt: number;
  readonly pr: number;
  readonly task: "rebase" | "fix";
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

/** A queue job, as the queue holds it. */
export interface QueueJob {
  readonly id: string;
  readonly spec: SandboxJob;
  /** It has no result yet. */
  readonly open: boolean;
}

/**
 * How long the queue waits for a request it started, from the job's record: the runner's whole
 * allowance for a job (`JOB_CEILING_MS`) and a margin for its stopping and its delivery's first
 * tries. A rebase that ran out of time and is asked again as a merge, a second runner job, gives
 * its queue job as long again from then (`Deps.extended`).
 */
export const DELIVERY_MARGIN_MS = 10 * 60_000;
export const JOB_WAIT_MS = Runner.JOB_CEILING_MS + DELIVERY_MARGIN_MS;

/** The digest the runner keys a request's job by, as a requester computes it. */
export const digestOf = JobRunner.digestOf;
