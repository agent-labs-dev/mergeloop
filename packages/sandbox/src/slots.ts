// Job slots: the one authority for how many jobs run, per installation and in all. A job holds one
// lease from acceptance to its end, covering every container it runs (it runs one at a time), so
// the leases bound the running containers too. These are the rules, as pure functions; the object
// that keeps the leases is `JobSlots.ts`.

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
/** Reconcile rounds a runner may fail before its lease is freed without it. */
export const FAILURES_MAX = 3;

export interface Lease {
  /** The runner's key: one job. */
  readonly key: string;
  readonly installationId: number;
  /** The runner's attempt at the job: every call about this lease names it. */
  readonly attempt: string;
  /** When the job must be over: its acceptance plus `JOB_CEILING_MS`. */
  readonly ceiling: number;
  /** When reconcile starts to ask about it: `ceiling + GRACE_MS`. */
  readonly expiresAt: number;
  /** Reconcile rounds in a row whose runner did not confirm its container stopped. */
  readonly failures: number;
}

export type Leases = ReadonlyMap<string, Lease>;

export interface AcquireRequest {
  readonly key: string;
  readonly installationId: number;
  /** A new one on each attempt; a replay sends the same. */
  readonly attempt: string;
  /** When the runner accepted the job: a replay sends the same. */
  readonly acceptedAt: number;
}

export type Acquired =
  | { readonly _tag: "Acquired"; readonly lease: Lease }
  /** A replay: the lease the attempt already holds, unchanged. */
  | { readonly _tag: "Held"; readonly lease: Lease }
  /** The key holds a lease for a later attempt, or another at the same time. */
  | { readonly _tag: "Superseded" }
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

export const acquire = (leases: Leases, req: AcquireRequest, limits = LIMITS): Acquired => {
  const held = leases.get(req.key);
  if (held !== undefined) {
    if (held.installationId !== req.installationId) return { _tag: "KeyReused" };
    if (held.attempt === req.attempt) return { _tag: "Held", lease: held };
    // A runner starts a new attempt only once the last one ended: its lease goes, and the new
    // one takes no second slot. An earlier attempt's late acquire takes nothing.
    const lease = leaseOf(req);
    return lease.ceiling > held.ceiling ? { _tag: "Acquired", lease } : { _tag: "Superseded" };
  }
  let mine = 0;
  for (const l of leases.values()) if (l.installationId === req.installationId) mine++;
  if (mine >= limits.perInstallation) return { _tag: "AtCapacity", scope: "installation" };
  if (leases.size >= limits.total) return { _tag: "AtCapacity", scope: "total" };
  return { _tag: "Acquired", lease: leaseOf(req) };
};

/** The leases reconcile asks about at `now`: past their expiry, the oldest first. */
export const due = (leases: Leases, now: number): Array<Lease> =>
  [...leases.values()]
    .filter((l) => l.expiresAt <= now)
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
  /** Its runner is broken: destroy its container as far as one can, and free the lease. */
  | { readonly _tag: "Abandon" };

export const judge = (lease: Lease, answer: Answer): Verdict => {
  if (answer._tag === "Stopped") return { _tag: "Release" };
  const failures = lease.failures + 1;
  return failures >= FAILURES_MAX
    ? { _tag: "Abandon" }
    : { _tag: "Keep", lease: { ...lease, failures } };
};
