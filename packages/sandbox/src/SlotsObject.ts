// The job slots' object as its Durable Object runs it: the logic (`JobSlots.ts`) over its rows,
// with its alarm kept on the next time it has something to do, and the runners reached through
// their namespace. The alarm is the object's own schedule; the Worker's cron also calls
// `reconcile`, so an alarm lost between a write and its rescheduling delays a round by at most
// the cron's period.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as JobSlots from "./JobSlots.ts";
import * as Slots from "./slots.ts";

/** How long after a round a lease it kept is asked about again: the cron's period. */
export const RETRY_MS = JobSlots.RETRY_MS;

/** The object's storage: the slots' rows, and when its last reconcile round began. */
export interface Storage extends JobSlots.Storage {
  readonly lastRound: Effect.Effect<number | null>;
  /** Records a round that began at `at`; the record never moves back. */
  readonly roundBegan: (at: number) => Effect.Effect<void>;
}

/**
 * When the object next has something to do: a lease's expiry, or the time an attempt seen with no
 * lease may be forgotten, each at its own time, a time already past included, which fires at once.
 * What was due when the last round began was asked about then: it is next due `RETRY_MS` after.
 * Never read from the clock, so a call that changes nothing leaves the alarm where it was.
 */
export const nextAlarm = (
  leases: Slots.Leases,
  seen: Slots.Seens,
  lastRound: number | null,
): number | null => {
  let next: number | null = null;
  const at = (due: number) => {
    const when = JobSlots.nextAsk(due, lastRound);
    if (next === null || when < next) next = when;
  };
  for (const l of leases.values()) at(l.expiresAt);
  for (const [key, s] of seen) if (!leases.has(key)) at(s.at + Slots.SEEN_FOR_MS);
  return next;
};

/** The object's alarm. Set only inside a storage transaction, meant to commit with the rows. */
export interface Alarm {
  readonly get: Effect.Effect<number | null>;
  readonly set: (at: number) => Effect.Effect<void>;
  readonly delete: Effect.Effect<void>;
}

/**
 * The object's calls over its rows, its runners and its alarm. Built on every activation, it
 * first sets the alarm from what the rows need, so an object rebuilt at any point keeps its
 * schedule. A call that changed the rows sets it again: never before now, and an alarm already due
 * is left to fire. Rounds run one at a time, whatever fires them, and a round records when it
 * began, with the alarm, before it asks anything, so a call meanwhile schedules from it. Once a
 * call has committed, failing to set the alarm does not fail it: the next call, round, activation
 * or the Worker's cron sets it.
 */
export const serve = (
  storage: Storage,
  runner: JobSlots.Runner,
  alarm: Alarm,
  limits = Slots.LIMITS,
) =>
  Effect.gen(function* () {
    const slots = yield* JobSlots.make(storage, runner, limits);
    const reschedule = (began?: number) =>
      storage.transaction(
        Effect.gen(function* () {
          if (began !== undefined) yield* storage.roundBegan(began);
          const want = nextAlarm(yield* storage.all, yield* storage.seen, yield* storage.lastRound);
          const now = yield* Clock.currentTimeMillis;
          // Written only when it moves. Due now: an alarm already due fires as it is; moving it
          // would push it back.
          const set = yield* alarm.get;
          if (want === null) {
            if (set !== null) yield* alarm.delete;
          } else if (want > now) {
            if (set !== want) yield* alarm.set(want);
          } else if (set === null || set > now) yield* alarm.set(now);
        }),
      );
    const after = (began?: number) => Effect.catchCause(reschedule(began), () => Effect.void);
    yield* reschedule();
    const oneRound = Semaphore.makeUnsafe(1);
    const round = Semaphore.withPermit(
      oneRound,
      Effect.gen(function* () {
        const began = yield* Clock.currentTimeMillis;
        yield* after(began);
        const report = yield* slots.reconcile;
        yield* after();
        return report;
      }),
    );
    return {
      acquire: (req: Slots.AcquireRequest) =>
        Effect.tap(slots.acquire(req), (got) => (got._tag === "Acquired" ? after() : Effect.void)),
      release: (key: string, attempt: number) =>
        // Freeing nothing, it may still remember the attempt released, a row forgotten in time.
        Effect.tap(slots.release(key, attempt), () => after()),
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
