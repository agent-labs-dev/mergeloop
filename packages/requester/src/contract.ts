// The requester's side of the job runner's contract: what it asks (the runner's own `Job.Request`)
// and what the runner delivers once an attempt of a job has ended, as the queue's adapter needs it.
//
// The runner's result today says how the runner ended a job, but not what the job's own program
// reported, nor what it told on the way, nor what its model calls cost. The delivered shape below
// adds those three, and names its job. Until it is built in `@mergeloop/sandbox`, it is this port's:
// the adapter and the tests' fake runner speak it, and once the runner's lands, these types become
// imports of it.
import type { Job, Runner } from "@mergeloop/sandbox";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Who a job is: the parts of a request the runner's key is made of. */
export type Who = Pick<Job.Request, "requesterTag" | "installationId" | "repoId" | "requesterId">;

/** The most events a job's result holds, and the longest message, as the runner checks at done. */
export const EVENTS_MAX = 500;
export const MESSAGE_MAX = 8 * 1024;

/** An event the job's program told: its kind and its message, as the Rust's `JobEvent`. */
export type JobEvent = { readonly kind: string; readonly message: string };

/**
 * How the job's program said it ended, as the Rust's `JobOutcome`: done, or why not. `unavailable`
 * only as the runner's refund rule allows it (a provider refused, and no model ever answered);
 * else the runner says `failed`.
 */
export type Outcome =
  | { readonly kind: "done" }
  | {
      readonly kind: "failed" | "over_turns" | "timed_out" | "unavailable";
      readonly reason: string;
    };

/** What a job's program reported, as the runner checked it at done. */
export type Ran = {
  readonly outcome: Outcome;
  /** In the order told, at most `EVENTS_MAX`, each message within `MESSAGE_MAX` bytes, no NUL. */
  readonly events: ReadonlyArray<JobEvent>;
};

/**
 * How the runner ended the attempt: the branch's new head, once moved; or why not. A job whose
 * program reported anything but `done` ends `Unfinished`, with its outcome's reason.
 */
export type Ending =
  | { readonly _tag: "Output"; readonly output: string }
  | {
      readonly _tag: "Failure";
      readonly failure: Runner.Failure | "Unfinished";
      readonly reason: string;
      /** The agent that could not be had, when that is why. */
      readonly agentUnavailable: string | null;
    };

/** What the runner delivers, once, for each attempt of a job that ended: until it is acked. */
export type Delivered = {
  readonly who: Who;
  readonly attempt: number;
  /** The request this attempt ran, as the runner holds it, and its digest. */
  readonly request: Job.Request;
  readonly digest: string;
  /** `null` when no program of the job reported: a clean rebase, an attempt that never ran. */
  readonly ran: Ran | null;
  readonly ending: Ending;
  /**
   * The proxy's meter, a `Metered.Summary` of `@mergeloop/core`, which the requester
   * writes to history as it is and reads nothing of: `null` when the job was granted no model.
   */
  readonly metered: unknown;
};

/** What the runner says of a job it holds: its attempt, the request's digest, its state. */
export type Status = { readonly attempt: number; readonly digest: string; readonly state: string };

/** The runner could not be asked: transient. */
export class RunnerUnavailable extends Schema.TaggedError<RunnerUnavailable>()(
  "RunnerUnavailable",
  { reason: Schema.String },
) {}

/** The runner, as a requester asks it: each call about one job, by who it is. */
export interface RunnerPort {
  readonly start: (request: Job.Request) => Effect.Effect<Runner.Reply, RunnerUnavailable>;
  /** The job's runner record, if it has one. */
  readonly status: (who: Who) => Effect.Effect<Status | undefined, RunnerUnavailable>;
  /** Stops the job's attempt of `digest`, if it is before its result: else nothing. */
  readonly cancel: (who: Who, digest: string) => Effect.Effect<void, RunnerUnavailable>;
  /** The requester took the result of `attempt`: the runner delivers it no more. */
  readonly ack: (who: Who, attempt: number) => Effect.Effect<void, RunnerUnavailable>;
}
