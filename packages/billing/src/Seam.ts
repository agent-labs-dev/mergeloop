// The queue loop's `Billing` seam (`packages/queue/src/Seams.ts`), satisfied by `QueueBilling` for
// one repo: `forQueue`. Typed here structurally, so the queue package is no dependency; the server,
// which binds it, checks it against the seam itself.
import type { PrNumber } from "@mergeloop/core";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type { BillingUnavailable, Held, QueueBillingShape } from "./Gate.ts";

export interface RepoOfWorkspace {
  readonly installationId: number;
  /** The workspace's account: the repo's owner. */
  readonly account: string;
}

/** An enqueue as the loop names it: the queue's `QueuedKey`. */
export interface QueuedKey {
  /** `owner/name`. */
  readonly repo: string;
  /** The unit's own number: a PR's, or its stack's top. */
  readonly pr: PrNumber;
  /**
   * Which enqueue of the unit it is (`enqueue <n>`, its nth, counted by the queue): the same for a
   * count told again, another for each enqueue.
   */
  readonly enqueue: string;
}

/** The loop's `Billing` seam, as this package satisfies it. */
export interface LoopBilling {
  readonly gate: (isPrivate: boolean) => Effect.Effect<Option.Option<Held>, BillingUnavailable>;
  readonly queued: (
    isPrivate: boolean,
    authors: ReadonlyArray<string>,
    key: QueuedKey,
  ) => Effect.Effect<void, BillingUnavailable>;
  readonly jobStarted: (
    isPrivate: boolean,
    jobId: string,
  ) => Effect.Effect<void, BillingUnavailable>;
  readonly jobEnded: (isPrivate: boolean, jobId: string) => Effect.Effect<void, BillingUnavailable>;
  /** A run its runner refused to start for now: its count taken back (`QueueBilling.jobRefused`). */
  readonly jobRefused: (
    isPrivate: boolean,
    jobId: string,
  ) => Effect.Effect<void, BillingUnavailable>;
}

/**
 * The count's key for an enqueue: every part of it, so two enqueues differing in any part (another
 * repo, PR, or enqueue of the same PR) count apart, and one told again counts once. A JSON array,
 * so no part can be read as two.
 */
export const enqueueKey = (key: QueuedKey): string =>
  JSON.stringify(["enqueue", key.repo, key.pr, key.enqueue]);

/**
 * `billing` for one repo of a workspace, as the loop calls it. A job's id is the deployment's own
 * (`<repo node id>/<trunk>/<pr>/<run>/<n>`), which is also how the proxy's record finds the job: it
 * is passed as it is, and the gate keeps its count under its hash (`countKey`).
 */
export const forQueue = (billing: QueueBillingShape, repo: RepoOfWorkspace): LoopBilling => ({
  gate: (isPrivate) => billing.gate(repo.installationId, repo.account, isPrivate),
  queued: (isPrivate, authors, key) =>
    billing.queued(repo.installationId, isPrivate, authors, enqueueKey(key)),
  jobStarted: (isPrivate, jobId) => billing.jobStarted(repo.installationId, isPrivate, jobId),
  jobEnded: (isPrivate, jobId) => billing.jobEnded(repo.installationId, isPrivate, jobId),
  jobRefused: (isPrivate, jobId) => billing.jobRefused(repo.installationId, isPrivate, jobId),
});
