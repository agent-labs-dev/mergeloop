// The queue loop's `Billing` seam (`packages/queue/src/Seams.ts`), satisfied by `QueueBilling` for
// one repo, typed structurally so the queue package is no dependency. Two adapters: `today`, for
// the seam as it is, and `typed`, for the seam with an error channel and keys; the binding picks
// one by name in `adapters`.
import { StoreError } from "@mergeloop/store/errors";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type { BillingUnavailable, Held, QueueBillingShape } from "./Gate.ts";

export interface RepoOfWorkspace {
  readonly installationId: number;
  /** The workspace's account: the repo's owner. */
  readonly account: string;
  /** `owner/name`, in the keys made here. */
  readonly repo: string;
}

/** The seam as it is: no error channel, no key. */
export interface LoopBilling {
  readonly gate: (isPrivate: boolean) => Effect.Effect<Option.Option<Held>>;
  readonly queued: (isPrivate: boolean, authors: ReadonlyArray<string>) => Effect.Effect<void>;
}

/** The seam as it will be: each failure typed, each count named by the loop. */
export interface LoopBillingTyped {
  readonly gate: (isPrivate: boolean) => Effect.Effect<Option.Option<Held>, BillingUnavailable>;
  readonly queued: (
    isPrivate: boolean,
    authors: ReadonlyArray<string>,
    key: string,
  ) => Effect.Effect<void, BillingUnavailable>;
  readonly jobStarted: (
    isPrivate: boolean,
    jobKey: string,
  ) => Effect.Effect<void, BillingUnavailable>;
  readonly jobEnded: (
    isPrivate: boolean,
    jobKey: string,
  ) => Effect.Effect<void, BillingUnavailable>;
}

/**
 * The seam as it is, whose type says it cannot fail. A plan or count that cannot be read or made
 * fails the step with the loop's own `StoreError`, which its `LoopError` already holds and it
 * handles as a store failure: from `gate`, in the repo's read, the repo's tick fails and runs
 * again at the next poll, as the Rust's did; from `queued`, which the loop's outbox calls after
 * the step that queued the PR commits, the delivery stops and the count is tried again at the next
 * alarm. Never a defect (it would escape the loop's per-trunk isolation), never an answer. Goes
 * when the loop's seam takes `typed`. Until then each count has a key of its own, so a count
 * delivered again, after a restart cut its delivery short, counts twice.
 */
const toLoop = (billing: QueueBillingShape, repo: RepoOfWorkspace): LoopBilling => {
  const asStoreFailure = <A>(e: Effect.Effect<A, BillingUnavailable>) =>
    Effect.mapError(
      e,
      (cause) => new StoreError({ message: `billing: ${String(cause.cause)}` }),
    ) as unknown as Effect.Effect<A>;
  return {
    gate: (isPrivate) => asStoreFailure(billing.gate(repo.installationId, repo.account, isPrivate)),
    queued: (isPrivate, authors) =>
      asStoreFailure(
        billing.queued(
          repo.installationId,
          isPrivate,
          authors,
          `pr:${repo.repo}:unkeyed:${crypto.randomUUID()}`,
        ),
      ),
  };
};

/** The seam as it will be: the gate's failures and the loop's keys, as they are. */
const toLoopTyped = (billing: QueueBillingShape, repo: RepoOfWorkspace): LoopBillingTyped => ({
  gate: (isPrivate) => billing.gate(repo.installationId, repo.account, isPrivate),
  queued: (isPrivate, authors, key) => billing.queued(repo.installationId, isPrivate, authors, key),
  jobStarted: (isPrivate, jobKey) => billing.jobStarted(repo.installationId, isPrivate, jobKey),
  jobEnded: (isPrivate, jobKey) => billing.jobEnded(repo.installationId, isPrivate, jobKey),
});

/** The adapters by the seam they fit: the binding names one, so the switch is one word. */
export const adapters = { today: toLoop, typed: toLoopTyped } as const;
export type SeamVersion = keyof typeof adapters;
