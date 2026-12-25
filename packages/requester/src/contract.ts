// The requester's side of the job runner's contract. What the runner delivers is the runner's own
// type (`Delivered` of `@mergeloop/sandbox`): this module re-exports it, never a copy, so the two
// cannot drift. Its port onto the runner is the runner's front (`Front` of `@mergeloop/sandbox`),
// bound to the requester's tag when built. What stays here is the requester's own: the runner's
// states as the requester reads them, and its error.
import type { Delivered as DeliveredOf, Front } from "@mergeloop/sandbox";
import * as Schema from "effect/Schema";

/** Who a job is: the runner's own (`Delivered.Who`). */
export type Who = DeliveredOf.Who;

/** What the runner delivers for an attempt that ended: the runner's own (`Delivered.Delivered`). */
export type Delivered = DeliveredOf.Delivered;

/**
 * What the runner says of a job it holds: its attempt, the request's digest and its state, as
 * `Runner.stateOf` names it (`Accepting`, `Leased`, then each phase). The front's own.
 */
export type Status = Front.Status;

/** A job as a requester names it to its front: its installation, repository and own id. */
export type JobOf = Front.JobOf;

/** The runner's states in which a job is not yet its: an acceptance it may still roll back. */
export const ACCEPTING: ReadonlySet<string> = new Set(["Accepting", "Leased"]);

/** What a job not started is refused as, the deployment's sandbox switched off: the PR is told so. */
export const OFF = "sandbox switched off";

/**
 * Why no job starts: the deployment's sandbox is switched off. What is already running is still
 * taken, stopped and settled; a job not yet started, or a stack's next layer, is not asked.
 */
export const SWITCHED_OFF =
  "this deployment's sandbox is switched off, so no job starts: queue the PR again once it is back on";

/** The runner could not be asked: transient. */
export class RunnerUnavailable extends Schema.TaggedError<RunnerUnavailable>()(
  "RunnerUnavailable",
  { reason: Schema.String },
) {}

/**
 * A start the runner was sent whose answer never came: it may hold the job. Unknown, never a
 * failure of the start: asked again under the same job, the start attaches to what it holds.
 * Only a start fails with it.
 */
export class StartUnanswered extends Schema.TaggedError<StartUnanswered>()("StartUnanswered", {
  reason: Schema.String,
}) {}

/**
 * The runner, as a requester asks it: the requester's front (`Front.make`), built once with the
 * requester's tag, which no call names. A job of another requester's cannot be reached through it:
 * it is told as a job never begun. A delivery the runner cannot read whole is
 * `JobRunner.DeliveryUnreadable`, never none.
 */
export type RunnerPort = Front.Front<RunnerUnavailable | StartUnanswered>;

/**
 * Whether `who` is a job of the requester `tag` in `place`: its tag, installation and repository.
 * Each requester also reads the id as one it makes; this is the part they share.
 */
export const ownedBy = (
  tag: string,
  place: { readonly installationId: number; readonly repoId: number },
  who: Who,
): boolean =>
  who.requesterTag === tag &&
  who.installationId === place.installationId &&
  who.repoId === place.repoId;

/**
 * What the adapter makes of a delivered attempt: take it, once it has done all it does with it (the
 * caller acks), or leave it unacked, its meaning waiting on a request the runner is still
 * accepting, or the delivery not its own: the runner tells it again.
 */
export type Taken = "ack" | "leave";
