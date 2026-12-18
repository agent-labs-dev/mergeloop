// Job slots: the one authority for how many jobs run, per installation and in all. A job holds one
// lease from acceptance to its end, covering every container it runs (it runs one at a time), so
// the leases bound the running containers too. These are the rules, as pure functions; the object
// that keeps the leases is `JobSlots.ts`.
//
// A lease leaves the slots on evidence that its attempt has nothing running, and on no other:
// 1. its runner's own release, sent once its machine knows no container of the attempt can run:
//    none started, or every one confirmed stopped;
// 2. a reconcile round's "stopped" from its runner;
// 3. an abandon, once the destroy of its attempt's containers is known done;
// 4. a later attempt of the same job taking the slot, once the earlier one's runner has said
//    "stopped" and the lease is still as it was asked about.
// Nothing else removes or replaces a lease: no expiry, no clock skew, no capacity, no purge.

import { reached } from "./time.ts";

/** The whole job, every phase: preparing 25 min, boot 5, run 42, publishing 20, rounded up. */
export const JOB_CEILING_MS = 90 * 60_000;
/** How long past its ceiling a lease waits before reconcile asks about it. */
export const GRACE_MS = 10 * 60_000;
export const PER_INSTALLATION = 12;
export const TOTAL = 64;

/** How many jobs may hold a lease: per installation, and in all. */
export interface Limits {
  readonly perInstallation: number;
  readonly total: number;
}

export const LIMITS: Limits = { perInstallation: PER_INSTALLATION, total: TOTAL };
/**
 * Reconcile rounds a runner may fail before its containers are destroyed without it; its lease is
 * freed only once that destroy is known done.
 */
export const FAILURES_MAX = 3;

export interface Lease {
  /** The runner's key: one job. */
  readonly key: string;
  readonly installationId: number;
  /** The runner's attempt at the job, numbered by the runner: every call about it names it. */
  readonly attempt: number;
  /** When the job must be over: its acceptance plus `JOB_CEILING_MS`. */
  readonly ceiling: number;
  /**
   * When reconcile next asks about it: `ceiling + GRACE_MS`, then `RETRY_MS` after the start of
   * each round that kept it.
   */
  readonly expiresAt: number;
  /** Reconcile rounds in a row whose runner did not confirm its container stopped. */
  readonly failures: number;
}

export type Leases = ReadonlyMap<string, Lease>;

export interface AcquireRequest {
  readonly key: string;
  readonly installationId: number;
  /** The runner's number for its attempt: higher for each new one; a replay sends the same. */
  readonly attempt: number;
  /** When the runner accepted the job: a replay sends the same. */
  readonly acceptedAt: number;
}

export type Acquired =
  | { readonly _tag: "Acquired"; readonly lease: Lease }
  /** A replay: the lease the attempt already holds, unchanged. */
  | { readonly _tag: "Held"; readonly lease: Lease }
  /**
   * A later attempt of the job whose earlier one holds the key: its runner must confirm that
   * one's containers stopped before `replace` gives this one the lease, in the same slot.
   */
  | { readonly _tag: "Confirm"; readonly held: Lease }
  /** A later attempt of the job has been seen, or this one was released: it takes nothing. */
  | { readonly _tag: "Superseded" }
  /** Accepted further than `ACQUIRE_WITHIN_MS` from now, either way: never granted. */
  | { readonly _tag: "Stale" }
  | { readonly _tag: "AtCapacity"; readonly scope: "installation" | "total" }
  /** The key holds a lease for another installation. */
  | { readonly _tag: "KeyReused" };

export const leaseOf = (req: AcquireRequest): Lease => {
  const ceiling = req.acceptedAt + JOB_CEILING_MS;
  return {
    key: req.key,
    installationId: req.installationId,
    attempt: req.attempt,
    ceiling,
    expiresAt: ceiling + GRACE_MS,
    failures: 0,
  };
};

/** The longest an acquire may take to arrive after its attempt was accepted. */
export const ACQUIRE_WITHIN_MS = 60_000;
/**
 * How long a key's highest attempt is remembered once no lease holds it: an earlier attempt's
 * acquire arriving meanwhile is superseded. A released attempt's is stopped by the key's fence,
 * whenever it arrives.
 */
export const SEEN_FOR_MS = 10 * 60_000;

/**
 * When an acquire stamped `acceptedAt` may be granted, on the slots' clock, whose instants are
 * whole milliseconds: from `opensAt` until `closesAt`, the first instant it never may again; within
 * `ACQUIRE_WITHIN_MS` of its stamp either way, both ends included, whatever the stamp. Whatever
 * else decides whether such an acquire could still come asks these, through `reached`.
 */
export const opensAt = (acceptedAt: number) => acceptedAt - ACQUIRE_WITHIN_MS;
export const closesAt = (acceptedAt: number) => Math.floor(acceptedAt + ACQUIRE_WITHIN_MS) + 1;

/** Whether an acquire stamped `acceptedAt` may be granted at `now`, on the slots' clock. */
export const acceptable = (acceptedAt: number, now: number): boolean =>
  reached(opensAt(acceptedAt), now) && !reached(closesAt(acceptedAt), now);

/** A key's highest attempt seen, whether it was released, and when that last changed. */
export interface Seen {
  readonly attempt: number;
  readonly released: boolean;
  readonly at: number;
}

export type Seens = ReadonlyMap<string, Seen>;

/**
 * A key's fence, raised as an attempt is released or its lease replaced: no acquire of `attempt`,
 * or of an earlier attempt of the key, is granted while it stands. It stands until `until`, the
 * `closesAt` of the latest stamp it was raised for, from which no such acquire is ever acceptable;
 * for ever when an attempt was released with no stamp. It is judged by the acquire's own stamp
 * against this clock alone, so no difference between the runner's clock and this one, nor any
 * delay of either message, lets a released attempt take a lease.
 */
export interface Fence {
  readonly attempt: number;
  readonly until: number | null;
}

export type Fences = ReadonlyMap<string, Fence>;

/** From this, on the slots' clock, an acquire stamped `acceptedAt` is never granted. */
export const fenceOf = closesAt;

/** Whether a fence ending at `until` may be lifted at `now`: no acquire it stops can come again. */
export const liftable = (until: number | null, now: number): boolean =>
  until !== null && reached(until, now);

/** `fence` raised for `attempt`, whose acquires are never acceptable from `until`. */
export const raised = (fence: Fence | undefined, attempt: number, until: number | null): Fence =>
  fence === undefined
    ? { attempt, until }
    : {
        attempt: Math.max(fence.attempt, attempt),
        until: fence.until === null || until === null ? null : Math.max(fence.until, until),
      };

/** The keys whose fence may be lifted: from its `until`, no acquire it stops is acceptable. */
export const lifted = (fences: Fences, now: number): Array<string> =>
  [...fences.entries()].filter(([, f]) => liftable(f.until, now)).map(([key]) => key);

export const acquire = (
  leases: Leases,
  seen: Seens,
  req: AcquireRequest,
  now: number,
  limits = LIMITS,
  fence?: Fence,
): Acquired => {
  const held = leases.get(req.key);
  if (held !== undefined && held.installationId !== req.installationId)
    return { _tag: "KeyReused" };
  // The lease this attempt holds, whatever its stamp: `Stale` and every refusal below say no lease
  // of it is written.
  if (held?.attempt === req.attempt) return { _tag: "Held", lease: held };
  // Either way: nothing ties the runner's clock to this one.
  if (!acceptable(req.acceptedAt, now)) return { _tag: "Stale" };
  // Released: whatever its stamp, and whenever it comes.
  if (fence !== undefined && req.attempt <= fence.attempt) return { _tag: "Superseded" };
  const last = seen.get(req.key);
  const highest = Math.max(held?.attempt ?? 0, last?.attempt ?? 0);
  if (req.attempt < highest || (last?.attempt === req.attempt && last.released))
    return { _tag: "Superseded" };
  if (held !== undefined) return { _tag: "Confirm", held };
  let mine = 0;
  for (const l of leases.values()) if (l.installationId === req.installationId) mine++;
  if (mine >= limits.perInstallation) return { _tag: "AtCapacity", scope: "installation" };
  if (leases.size >= limits.total) return { _tag: "AtCapacity", scope: "total" };
  return { _tag: "Acquired", lease: leaseOf(req) };
};

/** When a key's highest attempt may be forgotten, once no lease holds it. */
export const forgetAt = (s: Seen) => s.at + SEEN_FOR_MS;

/** The keys whose highest attempt may be forgotten: no lease holds them, and `SEEN_FOR_MS` passed. */
export const forgotten = (seen: Seens, leases: Leases, now: number): Array<string> =>
  [...seen.entries()]
    .filter(([key, s]) => !leases.has(key) && reached(forgetAt(s), now))
    .map(([key]) => key);

/** Whether reconcile asks about `lease` at `now`: from its expiry. */
export const isDue = (lease: Lease, now: number): boolean => reached(lease.expiresAt, now);

/** The leases reconcile asks about at `now`: past their expiry, the oldest first. */
export const due = (leases: Leases, now: number): Array<Lease> =>
  [...leases.values()]
    .filter((l) => isDue(l, now))
    .sort((a, b) => a.expiresAt - b.expiresAt || (a.key < b.key ? -1 : 1));

/** What a runner said when asked about its lease. */
export type Answer =
  /** Its containers are confirmed stopped. */
  | { readonly _tag: "Stopped" }
  /** Still running, past its ceiling: a runner must have destroyed it by then. */
  | { readonly _tag: "Running" }
  /** It threw, or did not answer in time. */
  | { readonly _tag: "Failed"; readonly reason: string };

export type Verdict =
  | { readonly _tag: "Release" }
  | { readonly _tag: "Keep"; readonly lease: Lease }
  /**
   * Its runner is broken: destroy its containers without it, and free the lease only once the
   * destroy is known done; else the lease is kept, and asked about again.
   */
  | { readonly _tag: "Abandon" };

export const judge = (lease: Lease, answer: Answer): Verdict => {
  if (answer._tag === "Stopped") return { _tag: "Release" };
  const failures = lease.failures + 1;
  return failures >= FAILURES_MAX
    ? { _tag: "Abandon" }
    : { _tag: "Keep", lease: { ...lease, failures } };
};
