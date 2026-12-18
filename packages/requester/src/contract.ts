// The requester's side of the job runner's contract. What the runner delivers is the runner's own
// type (`Delivered` of `@mergeloop/sandbox`): this module re-exports it, never a copy, so the two
// cannot drift. What stays here is the requester's own: its port onto the runner (the calls it
// makes, as it makes them), the runner's state as the requester reads it, and its error.
import type { Delivered as DeliveredOf, Job, Runner } from "@mergeloop/sandbox";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Who a job is: the runner's own (`Delivered.Who`). */
export type Who = DeliveredOf.Who;

/** What the runner delivers for an attempt that ended: the runner's own (`Delivered.Delivered`). */
export type Delivered = DeliveredOf.Delivered;

/**
 * What the runner says of a job it holds: its attempt, the request's digest and its state, as
 * `Runner.stateOf` names it (`Accepting`, `Leased`, then each phase).
 */
export interface Status {
  readonly attempt: number;
  readonly digest: string;
  readonly state: string;
}

/** The runner's states in which a job is not yet its: an acceptance it may still roll back. */
export const ACCEPTING: ReadonlySet<string> = new Set(["Accepting", "Leased"]);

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

/**
 * What the requester answers a delivery: taken (acked, whatever it did with it); not its own,
 * which it leaves untouched and unacked, so the job's own requester gets it; or not yet, its
 * meaning waiting on a request the runner is still accepting, left unacked to come again. The
 * runner's `deliver` reads either of the last two as a delivery not taken, and tries again.
 */
export type Taken = "taken" | "not ours" | "not yet";
