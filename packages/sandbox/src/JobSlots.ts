// The job slots' object, as its logic over three ports: its storage, the runners, and the clock.
// Everything it knows is in storage, written in one transaction per decision, so an object
// rebuilt at any point carries on; only a reconcile in flight is lost, and the next one asks
// again. The Durable Object binds these ports to its SQLite and to the runners' namespace.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Slots from "./slots.ts";
import { reached } from "./time.ts";

/** The object's storage. `transaction` runs its effect alone, and all of it or none. */
export interface Storage {
  readonly all: Effect.Effect<Slots.Leases>;
  readonly put: (lease: Slots.Lease) => Effect.Effect<void>;
  readonly remove: (key: string) => Effect.Effect<void>;
  /** Each key's highest attempt seen, kept past its lease so an earlier attempt finds it. */
  readonly seen: Effect.Effect<Slots.Seens>;
  readonly see: (key: string, seen: Slots.Seen) => Effect.Effect<void>;
  readonly forget: (key: string) => Effect.Effect<void>;
  /** Each key's fence, raised as its attempts are released (`Slots.Fence`). */
  readonly fences: Effect.Effect<Slots.Fences>;
  readonly fence: (key: string, fence: Slots.Fence) => Effect.Effect<void>;
  readonly lift: (key: string) => Effect.Effect<void>;
  readonly transaction: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
}

/** Which lease a call is about: a runner acts only if it names its current attempt. */
export type LeaseId = Pick<Slots.Lease, "key" | "attempt" | "ceiling">;

/** The runner of one job, as the slots reach it. */
export interface Runner {
  /**
   * Past the lease's `ceiling`: destroy the attempt's containers, then say whether they are
   * confirmed stopped. Destroys before it reads its own storage, so a runner whose storage is
   * broken still stops what it runs. An attempt that is not its current one is over: "stopped".
   */
  readonly reconcile: (lease: LeaseId) => Effect.Effect<"stopped" | "running", unknown>;
  /**
   * Whether the attempt's containers are confirmed stopped, touching nothing: asked before a later
   * attempt of the job takes its lease. An attempt that is not the runner's current one is over.
   */
  readonly confirm: (lease: LeaseId) => Effect.Effect<"stopped" | "running", unknown>;
  /** Destroys the attempt's container and touches nothing else: for a runner that fails reconcile. */
  readonly destroy: (lease: LeaseId) => Effect.Effect<void, unknown>;
}

/** How long a runner has to answer. */
export const ANSWER_WITHIN_MS = 30_000;
/** How long after a round a lease it kept is asked about again: the cron's period. */
export const RETRY_MS = 10 * 60_000;

/**
 * When something due at `due` is next asked about: at its time, or, when the round that began at
 * `lastRound` was to ask about it and did not get to, `RETRY_MS` after that round.
 */
export const nextAsk = (due: number, lastRound: number | null): number =>
  lastRound !== null && reached(due, lastRound) ? lastRound + RETRY_MS : due;

/** How many runners a reconcile asks at once. */
export const ASKED_AT_ONCE = 8;

/** What an acquire comes to: a later attempt whose earlier one was not confirmed stopped is busy. */
export type Acquire = Exclude<Slots.Acquired, { _tag: "Confirm" }> | { readonly _tag: "Busy" };

export interface Report {
  readonly released: ReadonlyArray<string>;
  readonly kept: ReadonlyArray<string>;
  readonly abandoned: ReadonlyArray<{ readonly key: string; readonly destroyed: boolean }>;
}

export const make = (storage: Storage, runner: Runner, limits = Slots.LIMITS) =>
  Effect.sync(() => {
    /** Whether storage still holds `lease` as it was read: same attempt, count and ceiling. */
    const unchanged = (lease: Slots.Lease) =>
      Effect.map(storage.all, (all) => {
        const now = all.get(lease.key);
        return (
          now !== undefined &&
          now.attempt === lease.attempt &&
          now.installationId === lease.installationId &&
          now.ceiling === lease.ceiling &&
          now.failures === lease.failures
        );
      });

    /**
     * Frees the lease of `attempt`, once its containers are confirmed stopped. A release from
     * another attempt, earlier or late, frees nothing. Either way the key is fenced against an
     * acquire of the attempt still on its way, until its stamp, `acceptedAt`, is past
     * `ACQUIRE_WITHIN_MS` on this clock; with no stamp, for ever. Idempotent.
     */
    const release = (key: string, attempt: number, acceptedAt?: number) =>
      storage.transaction(
        Effect.gen(function* () {
          const held = (yield* storage.all).get(key);
          const until = acceptedAt === undefined ? null : Slots.fenceOf(acceptedAt);
          if (held?.attempt !== attempt) {
            yield* released(key, attempt, until);
            return false;
          }
          yield* free(held);
          return true;
        }),
      );

    /** When a lease's attempt's acquires close: its stamp is its ceiling's, less the ceiling. */
    const untilOf = (lease: Slots.Lease) => Slots.fenceOf(lease.ceiling - Slots.JOB_CEILING_MS);

    /** Frees a lease, and remembers its attempt was released, so it never comes back. */
    const free = (lease: Slots.Lease) =>
      Effect.gen(function* () {
        yield* storage.remove(lease.key);
        yield* released(lease.key, lease.attempt, untilOf(lease));
      });

    /**
     * Raises the key's fence for `attempt` until `until`, unless it would already be liftable: then
     * no acquire it would stop is acceptable any more. Raised again to the same, it writes nothing.
     */
    const fenced = (key: string, attempt: number, until: number | null) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const was = (yield* storage.fences).get(key);
        const fence = Slots.raised(was, attempt, until);
        const moved =
          was === undefined || was.attempt !== fence.attempt || was.until !== fence.until;
        if (moved && !Slots.liftable(fence.until, now)) yield* storage.fence(key, fence);
      });

    /**
     * Fences the key against `attempt`, until `until`, then remembers it released, unless a later
     * one of the key has been seen, or it already is. A release said again writes nothing.
     */
    const released = (key: string, attempt: number, until: number | null) =>
      Effect.gen(function* () {
        yield* fenced(key, attempt, until);
        const last = (yield* storage.seen).get(key);
        if (
          last !== undefined &&
          (attempt < last.attempt || (attempt === last.attempt && last.released))
        )
          return;
        yield* storage.see(key, { attempt, released: true, at: yield* Clock.currentTimeMillis });
      });

    /** One decision on `req`, in one transaction; a lease granted is written with its attempt. */
    const decide = (req: Slots.AcquireRequest, confirmed?: Slots.Lease) =>
      storage.transaction(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const got = Slots.acquire(
            yield* storage.all,
            yield* storage.seen,
            req,
            now,
            limits,
            (yield* storage.fences).get(req.key),
          );
          const replacing =
            got._tag === "Confirm" &&
            confirmed !== undefined &&
            got.held.attempt === confirmed.attempt &&
            got.held.ceiling === confirmed.ceiling;
          if (got._tag !== "Acquired" && !replacing) return got;
          // The lease replaced is its attempt's last: fenced as a release of it would be.
          if (replacing) yield* fenced(got.held.key, got.held.attempt, untilOf(got.held));
          const lease = Slots.leaseOf(req);
          yield* storage.put(lease);
          yield* storage.see(req.key, { attempt: req.attempt, released: false, at: now });
          return { _tag: "Acquired", lease } as const;
        }),
      );

    /**
     * A lease for `req`. A later attempt whose earlier one holds the key gets it only once that
     * one's runner confirms its containers stopped, and then in the same slot; else it is busy.
     */
    const acquire = (req: Slots.AcquireRequest): Effect.Effect<Acquire> =>
      Effect.gen(function* () {
        const first = yield* decide(req);
        if (first._tag !== "Confirm") return first;
        if ((yield* answer(first.held, runner.confirm))._tag !== "Stopped")
          return { _tag: "Busy" } as const;
        const second = yield* decide(req, first.held);
        return second._tag === "Confirm" ? ({ _tag: "Busy" } as const) : second;
      });

    const answer = (lease: Slots.Lease, ask = runner.reconcile) =>
      ask({ key: lease.key, attempt: lease.attempt, ceiling: lease.ceiling }).pipe(
        Effect.timeoutOption(ANSWER_WITHIN_MS),
        Effect.map(
          (a): Slots.Answer =>
            a._tag === "None"
              ? { _tag: "Failed", reason: "no answer" }
              : a.value === "stopped"
                ? { _tag: "Stopped" }
                : { _tag: "Running" },
        ),
        Effect.catchCause(() => Effect.succeed<Slots.Answer>({ _tag: "Failed", reason: "threw" })),
      );

    /** Writes `write` only if the lease is still as it was asked about. */
    const ifUnchanged = (lease: Slots.Lease, write: Effect.Effect<void>) =>
      storage.transaction(
        Effect.gen(function* () {
          if (!(yield* unchanged(lease))) return false;
          yield* write;
          return true;
        }),
      );

    /**
     * Asks one lease's runner, then applies the verdict if the lease is as it was asked. A lease
     * to abandon is checked before its container is destroyed, and the runner checks the attempt.
     */
    const ask = (lease: Slots.Lease, began: number) =>
      Effect.gen(function* () {
        const verdict = Slots.judge(lease, yield* answer(lease));
        if (verdict._tag !== "Abandon") {
          const write =
            verdict._tag === "Keep"
              ? storage.put({
                  ...verdict.lease,
                  expiresAt: Math.max(verdict.lease.expiresAt, began + RETRY_MS),
                })
              : free(lease);
          return {
            key: lease.key,
            verdict,
            destroyed: false,
            applied: yield* ifUnchanged(lease, write),
          };
        }
        if (!(yield* storage.transaction(unchanged(lease)))) {
          return { key: lease.key, verdict, destroyed: false, applied: false };
        }
        const destroyed = yield* runner
          .destroy({ key: lease.key, attempt: lease.attempt, ceiling: lease.ceiling })
          .pipe(
            Effect.timeoutOption(ANSWER_WITHIN_MS),
            Effect.map((d) => d._tag === "Some"),
            Effect.catchCause(() => Effect.succeed(false)),
          );
        // Freed only once its containers are known gone: a destroy not known to be done keeps the
        // lease, asked about again next round, as a runner that keeps it running is.
        const write = destroyed
          ? free(lease)
          : storage.put({ ...lease, expiresAt: Math.max(lease.expiresAt, began + RETRY_MS) });
        const applied = yield* ifUnchanged(lease, write);
        return { key: lease.key, verdict, destroyed, applied };
      });

    /**
     * A round: forgets attempts seen long enough, lifts fences past their time, and asks about
     * every lease due. A lease it keeps
     * is next due `RETRY_MS` after the round began, so its failures count once a round, however
     * often a round is run.
     */
    const reconcile: Effect.Effect<Report> = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* storage.transaction(
        Effect.gen(function* () {
          for (const key of Slots.forgotten(yield* storage.seen, yield* storage.all, now)) {
            yield* storage.forget(key);
          }
          for (const key of Slots.lifted(yield* storage.fences, now)) yield* storage.lift(key);
        }),
      );
      const due = Slots.due(yield* storage.transaction(storage.all), now);
      const asked = yield* Effect.forEach(due, (l) => ask(l, now), { concurrency: ASKED_AT_ONCE });
      const done = asked.filter((a) => a.applied);
      return {
        released: done.filter((a) => a.verdict._tag === "Release").map((a) => a.key),
        kept: done.filter((a) => a.verdict._tag === "Keep").map((a) => a.key),
        // Each abandon tried, and whether its destroy is known done: only then is its lease freed.
        abandoned: done
          .filter((a) => a.verdict._tag === "Abandon")
          .map((a) => ({ key: a.key, destroyed: a.destroyed })),
      };
    });

    return { acquire, release, reconcile };
  });

/** Storage in memory, which outlives the objects made over it: a rebuild reads what it left. */
export const memoryStorage = () => {
  let leases = new Map<string, Slots.Lease>();
  let seen = new Map<string, Slots.Seen>();
  let fences = new Map<string, Slots.Fence>();
  const lock = Semaphore.makeUnsafe(1);
  // Each yields first, as a storage call over the network would, so a call outside a
  // transaction can land between another's read and write.
  const op = <A>(f: () => A) => Effect.andThen(Effect.yieldNow, Effect.sync(f));
  const storage: Storage & {
    readonly snapshot: () => Slots.Leases;
    readonly seenSnapshot: () => Slots.Seens;
    readonly fencesSnapshot: () => Slots.Fences;
  } = {
    all: op(() => new Map(leases)),
    put: (lease) => op(() => void leases.set(lease.key, lease)),
    remove: (key) => op(() => void leases.delete(key)),
    seen: op(() => new Map(seen)),
    see: (key, s) => op(() => void seen.set(key, s)),
    forget: (key) => op(() => void seen.delete(key)),
    fences: op(() => new Map(fences)),
    fence: (key, f) => op(() => void fences.set(key, f)),
    lift: (key) => op(() => void fences.delete(key)),
    transaction: (effect) =>
      Semaphore.withPermit(
        lock,
        Effect.suspend(() => {
          const saved = [new Map(leases), new Map(seen), new Map(fences)] as const;
          return effect.pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                [leases, seen, fences] = saved;
              }),
            ),
          );
        }),
      ),
    snapshot: () => new Map(leases),
    seenSnapshot: () => new Map(seen),
    fencesSnapshot: () => new Map(fences),
  };
  return storage;
};
