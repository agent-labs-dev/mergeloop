// The job slots' object as its Durable Object runs it: the logic (`JobSlots.ts`) over its rows,
// with its alarm kept on the next time it has something to do, set in the transaction of every
// write, and the runners reached through their namespace. The Worker's cron also calls
// `reconcile`.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as JobSlots from "./JobSlots.ts";
import * as Slots from "./slots.ts";
import { reached } from "./time.ts";

/** How long after a round a lease it kept is asked about again: the cron's period. */
export const RETRY_MS = JobSlots.RETRY_MS;

/** The object's storage: the slots' rows, and when its last reconcile round began. */
export interface Storage extends JobSlots.Storage {
  readonly lastRound: Effect.Effect<number | null>;
  /** Records a round that began at `at`; the record never moves back. */
  readonly roundBegan: (at: number) => Effect.Effect<void>;
}

/**
 * When the object next has something to do: a lease's expiry, the time an attempt seen with no
 * lease may be forgotten, or the time a key's fence may be lifted, each at its own time, a time already past included, which fires at once.
 * What was due when the last round began was asked about then: it is next due `RETRY_MS` after.
 * Never read from the clock, so a call that changes nothing leaves the alarm where it was.
 */
export const nextAlarm = (
  leases: Slots.Leases,
  seen: Slots.Seens,
  lastRound: number | null,
  fences: Slots.Fences,
): number | null => {
  let next: number | null = null;
  const at = (due: number) => {
    const when = JobSlots.nextAsk(due, lastRound);
    if (next === null || when < next) next = when;
  };
  for (const l of leases.values()) at(l.expiresAt);
  // Each at the instant its own rule first holds: a lease due, a key forgotten, a fence lifted.
  for (const [key, s] of seen) if (!leases.has(key)) at(Slots.forgetAt(s));
  for (const f of fences.values()) if (f.until !== null) at(f.until);
  return next;
};

/**
 * `effect` at one time: the clock read once, and every read of it in `effect` that time, so what
 * one transaction decides and the alarm it sets agree.
 */
const atOneTime = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Clock.clockWith((clock) => {
    const at = clock.currentTimeMillisUnsafe();
    const fixed: Clock.Clock = {
      ...clock,
      currentTimeMillisUnsafe: () => at,
      currentTimeMillis: Effect.succeed(at),
      currentTimeNanosUnsafe: () => BigInt(at) * 1_000_000n,
      currentTimeNanos: Effect.succeed(BigInt(at) * 1_000_000n),
    };
    return Effect.provideService(effect, Clock.Clock, fixed);
  });

/** The object's alarm. Set only inside a storage transaction, meant to commit with the rows. */
export interface Alarm {
  readonly get: Effect.Effect<number | null>;
  readonly set: (at: number) => Effect.Effect<void>;
  readonly delete: Effect.Effect<void>;
}

/**
 * The object's calls over its rows, its runners and its alarm. Built on every activation, it
 * first sets the alarm from what the rows need, so an object rebuilt at any point keeps its
 * schedule. Every transaction sets it again from what it leaves, and commits with it: never
 * before now, and an alarm already due is left to fire. Rounds run one at a time, whatever fires
 * them, and a round records when it began, with the alarm, before it asks anything, so a call
 * meanwhile schedules from it.
 */
export const serve = (
  storage: Storage,
  runner: JobSlots.Runner,
  alarm: Alarm,
  limits = Slots.LIMITS,
) =>
  Effect.gen(function* () {
    /**
     * The alarm, set from the rows inside the transaction that wrote them, so the two commit
     * together. Written only when it moves. Due now: an alarm already due fires as it is; moving it
     * would push it back.
     */
    const schedule = Effect.gen(function* () {
      const want = nextAlarm(
        yield* storage.all,
        yield* storage.seen,
        yield* storage.lastRound,
        yield* storage.fences,
      );
      const now = yield* Clock.currentTimeMillis;
      const set = yield* alarm.get;
      if (want === null) {
        if (set !== null) yield* alarm.delete;
      } else if (!reached(want, now)) {
        if (set !== want) yield* alarm.set(want);
      } else if (set === null || !reached(set, now)) yield* alarm.set(now);
    });
    // Every transaction of the slots sets the alarm from what it leaves.
    const slots = yield* JobSlots.make(
      {
        ...storage,
        transaction: (e) => storage.transaction(atOneTime(Effect.tap(e, () => schedule))),
      },
      runner,
      limits,
    );
    /** A round begins: recorded, with the alarm, at the one time its transaction reads. */
    const begin = storage.transaction(
      atOneTime(
        Effect.andThen(
          Effect.flatMap(Clock.currentTimeMillis, (began) => storage.roundBegan(began)),
          schedule,
        ),
      ),
    );
    yield* storage.transaction(atOneTime(schedule));
    const oneRound = Semaphore.makeUnsafe(1);
    const round = Semaphore.withPermit(
      oneRound,
      Effect.gen(function* () {
        yield* begin;
        return yield* slots.reconcile;
      }),
    );
    return {
      acquire: slots.acquire,
      release: slots.release,
      /** A round for the Worker's cron. */
      reconcile: round,
      /** The object's alarm: a round, which also forgets attempts seen long enough. */
      alarm: round,
    };
  });

/** One runner, as its object answers the slots. */
export type RunnerStub = JobSlots.Runner;

/** The runners' namespace: one object per job, named by the job's key. */
export interface RunnerNamespace {
  readonly getByName: (name: string) => RunnerStub;
}

/** The runner of each lease, reached by its key. A stub that cannot be made fails the call. */
export const runnersOf = (runners: RunnerNamespace): JobSlots.Runner => {
  const at = (lease: JobSlots.LeaseId) => Effect.try(() => runners.getByName(lease.key));
  return {
    confirm: (lease) => Effect.flatMap(at(lease), (r) => r.confirm(lease)),
    reconcile: (lease) => Effect.flatMap(at(lease), (r) => r.reconcile(lease)),
    destroy: (lease) => Effect.flatMap(at(lease), (r) => r.destroy(lease)),
  };
};
