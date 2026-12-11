// The job slots' object as its Durable Object runs it: the logic (`JobSlots.ts`) over its rows,
// with its alarm kept on the next time it has something to do, and the runners reached through
// their namespace. The alarm is the object's own schedule; the Worker's cron also calls
// `reconcile`, so an alarm lost between a write and its rescheduling only delays a round.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as JobSlots from "./JobSlots.ts";
import * as Slots from "./slots.ts";

/** How long after a round the object asks again about what that round left due: the cron's. */
export const RETRY_MS = 10 * 60_000;

/**
 * When the object next has something to do: a lease's expiry, or the time an attempt seen with no
 * lease may be forgotten. Whatever is due already is asked again `RETRY_MS` on. None for nothing.
 */
export const nextAlarm = (leases: Slots.Leases, seen: Slots.Seens, now: number): number | null => {
  let next: number | null = null;
  const at = (due: number) => {
    const when = due > now ? due : now + RETRY_MS;
    if (next === null || when < next) next = when;
  };
  for (const l of leases.values()) at(l.expiresAt);
  for (const [key, s] of seen) if (!leases.has(key)) at(s.at + Slots.SEEN_FOR_MS);
  return next;
};

/** The object's alarm. Called only inside a storage transaction, so it commits with the rows. */
export interface Alarm {
  readonly set: (at: number) => Effect.Effect<void>;
  readonly delete: Effect.Effect<void>;
}

/**
 * The object's calls over its rows, its runners and its alarm. Built on every activation, it
 * first sets the alarm from what the rows need, so an object rebuilt at any point keeps its
 * schedule; then every call sets it again once it is done.
 */
export const serve = (
  storage: JobSlots.Storage,
  runner: JobSlots.Runner,
  alarm: Alarm,
  limits = Slots.LIMITS,
) =>
  Effect.gen(function* () {
    const slots = yield* JobSlots.make(storage, runner, limits);
    const reschedule = storage.transaction(
      Effect.gen(function* () {
        const want = nextAlarm(
          yield* storage.all,
          yield* storage.seen,
          yield* Clock.currentTimeMillis,
        );
        yield* want === null ? alarm.delete : alarm.set(want);
      }),
    );
    const then = <A>(call: Effect.Effect<A>) => Effect.tap(call, () => reschedule);
    yield* reschedule;
    return {
      acquire: (req: Slots.AcquireRequest) => then(slots.acquire(req)),
      release: (key: string, attempt: number) => then(slots.release(key, attempt)),
      reconcile: then(slots.reconcile),
      /** The object's alarm: a reconcile round, which also forgets attempts seen long enough. */
      alarm: then(slots.reconcile),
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
