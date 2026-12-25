// One step of a queue job's at a time. The requesters run in the repo's object, beside the queue,
// and the runner's messages are forwarded there: so a lock per queue job held in that object's
// memory serialises every step of the job's (its start, a delivery, its cancel). An object that
// restarts loses the lock together with every fiber that held it.
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

export interface JobLock {
  /** Runs `step` alone among queue job `id`'s steps: one at a time, in order. */
  readonly exclusively: <A, E, R>(
    id: string,
    step: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

/** A lock per queue job in memory, kept while any step holds or waits on it. */
export const memoryJobLock = (): JobLock => {
  const locks = new Map<string, { readonly lock: Semaphore.Semaphore; users: number }>();
  return {
    exclusively: (id, step) =>
      Effect.suspend(() => {
        let held = locks.get(id);
        if (held === undefined) {
          held = { lock: Semaphore.makeUnsafe(1), users: 0 };
          locks.set(id, held);
        }
        const h = held;
        h.users += 1;
        return h.lock.withPermit(step).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              h.users -= 1;
              if (h.users === 0) locks.delete(id);
            }),
          ),
        );
      }),
  };
};
