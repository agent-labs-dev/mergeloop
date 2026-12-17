// The requester's side of the job runner's contract: what it asks (the runner's own `Job.Request`)
// and what the runner delivers once an attempt of a job has ended, as the queue's adapter needs it.
//
// The delivered shape is the runner's (`packages/sandbox/src/delivered.ts`, not yet on `main`):
// who the job is, the attempt and the request it ran, how the runner ended it (its own `Result`,
// with `Unfinished` for a program that reported anything but done), and what the job's program
// reported, its `result.json` as the protocol has it. Until the runner's lands, the types are
// written here in its shape; then they become imports of it.
import type { JobResult, ReviewOutput } from "@mergeloop/protocol";
import type { Job, Runner } from "@mergeloop/sandbox";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Who a job is: the parts of a request the runner's key is made of. */
export type Who = Pick<Job.Request, "requesterTag" | "installationId" | "repoId" | "requesterId">;

/**
 * How the runner ended an attempt: its own `Result`, and `Unfinished` where the job's program
 * reported anything but done, with the program's reason (its outcome is beside it, in `ran`).
 */
export type Ending =
  | Runner.Result
  | {
      readonly _tag: "Failure";
      readonly failure: "Unfinished";
      readonly reason: string;
      readonly agentUnavailable?: string;
    };

/** What the runner delivers, once, for each attempt of a job that ended: until it is acked. */
export interface Delivered {
  readonly who: Who;
  readonly attempt: number;
  /** The request this attempt ran, as the runner holds it, and its digest. */
  readonly request: Job.Request;
  readonly digest: string;
  readonly ending: Ending;
  /**
   * What the job's program reported, checked at done, its `unavailable` only as the refund rule
   * allows. None when no program reported: a clean rebase, an attempt that never ran.
   */
  readonly ran: JobResult | null;
  /** A done review's findings, as checked at done; else none. The runner's always says. */
  readonly review?: ReviewOutput | null;
  /** A done question's answer, as checked at done; else none. The runner's always says. */
  readonly answer?: string | null;
  /**
   * The proxy's meter, a `Metered.Summary` of `@mergeloop/core`, which the requester writes to
   * history as it is and reads nothing of. Absent until the runner carries it.
   */
  readonly metered?: unknown;
}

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
