// The job slots' object, as its logic over three ports: its storage, the runners, and the clock.
// Everything it knows is in storage, written in one transaction per decision, so an object
// rebuilt at any point carries on; only a reconcile in flight is lost, and the next one asks
// again. The Durable Object binds these ports to its SQLite and to the runners' namespace.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as Slots from "./slots.ts";

/** The object's storage. `transaction` runs its effect alone, and all of it or none. */
export interface Storage {
  readonly all: Effect.Effect<Slots.Leases>;
  readonly put: (lease: Slots.Lease) => Effect.Effect<void>;
  readonly remove: (key: string) => Effect.Effect<void>;
  readonly transaction: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
}

/** The runner of one job, as the slots reach it. */
export interface Runner {
  /**
   * Past the lease's `ceiling`: destroy the job's containers, then say whether they are confirmed
   * stopped. Destroys before it reads its own storage, so a runner whose storage is broken still
   * stops what it runs.
   */
  readonly reconcile: (
    key: string,
    ceiling: number,
  ) => Effect.Effect<"stopped" | "running", unknown>;
  /** Destroys the job's container and touches nothing else: for a runner that fails reconcile. */
  readonly destroy: (key: string) => Effect.Effect<void, unknown>;
}

/** How long a runner has to answer. */
export const ANSWER_WITHIN_MS = 30_000;
/** How many runners a reconcile asks at once. */
export const ASKED_AT_ONCE = 8;

export interface Report {
  readonly released: ReadonlyArray<string>;
  readonly kept: ReadonlyArray<string>;
  readonly abandoned: ReadonlyArray<{ readonly key: string; readonly destroyed: boolean }>;
}

export const make = (storage: Storage, runner: Runner, limits = Slots.LIMITS) =>
  Effect.sync(() => {
    const acquire = (req: Slots.AcquireRequest) =>
      storage.transaction(
        Effect.gen(function* () {
          const got = Slots.acquire(yield* storage.all, req, limits);
          if (got._tag === "Acquired") yield* storage.put(got.lease);
          return got;
        }),
      );

    /** Frees a lease: only once its job's containers are confirmed stopped. Idempotent. */
    const release = (key: string) => storage.remove(key);

    const answer = (lease: Slots.Lease) =>
      runner.reconcile(lease.key, lease.ceiling).pipe(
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

    /** Asks one lease's runner, then applies the verdict if the lease is as it was asked. */
    const ask = (lease: Slots.Lease) =>
      Effect.gen(function* () {
        const verdict = Slots.judge(lease, yield* answer(lease));
        const destroyed =
          verdict._tag === "Abandon"
            ? yield* runner.destroy(lease.key).pipe(
                Effect.timeoutOption(ANSWER_WITHIN_MS),
                Effect.map((d) => d._tag === "Some"),
                Effect.catchCause(() => Effect.succeed(false)),
              )
            : false;
        const applied = yield* storage.transaction(
          Effect.gen(function* () {
            const now = (yield* storage.all).get(lease.key);
            // Released, taken again, or counted by another reconcile meanwhile: not ours to judge.
            if (now?.ceiling !== lease.ceiling || now.failures !== lease.failures) return false;
            if (verdict._tag === "Keep") yield* storage.put(verdict.lease);
            else yield* storage.remove(lease.key);
            return true;
          }),
        );
        return { key: lease.key, verdict, destroyed, applied };
      });

    const reconcile: Effect.Effect<Report> = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const due = Slots.due(yield* storage.transaction(storage.all), now);
      const asked = yield* Effect.forEach(due, ask, { concurrency: ASKED_AT_ONCE });
      const done = asked.filter((a) => a.applied);
      return {
        released: done.filter((a) => a.verdict._tag === "Release").map((a) => a.key),
        kept: done.filter((a) => a.verdict._tag === "Keep").map((a) => a.key),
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
  const lock = Semaphore.makeUnsafe(1);
  const storage: Storage & { readonly snapshot: () => Slots.Leases } = {
    all: Effect.sync(() => new Map(leases)),
    put: (lease) =>
      Effect.sync(() => {
        leases.set(lease.key, lease);
      }),
    remove: (key) =>
      Effect.sync(() => {
        leases.delete(key);
      }),
    transaction: (effect) =>
      Semaphore.withPermit(
        lock,
        Effect.suspend(() => {
          const saved = new Map(leases);
          return effect.pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                leases = saved;
              }),
            ),
          );
        }),
      ),
    snapshot: () => new Map(leases),
  };
  return storage;
};
