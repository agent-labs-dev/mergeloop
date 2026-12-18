// What a requester's tests use in place of the platform (`@mergeloop/sandbox/testing`), never what
// a Worker is built from.
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type { RunnerApi, Runners } from "./front.ts";

/**
 * Runners in memory, one for each key, made by `make` on the key's first use and kept: as the
 * platform's namespace finds a job's object by its key. Calls that ask for one key at once are
 * handed the one runner; a `make` that fails is forgotten, for the next call to try again.
 *
 * What a test on it cannot show: an object evicted and loaded again from its rows; an alarm firing
 * on its own; a value crossing RPC by structured clone; an object made on the platform by the
 * first question asked of it.
 */
export const memoryRunners = <E>(make: (key: string) => Effect.Effect<RunnerApi<E>, E>) => {
  const made = new Map<string, Deferred.Deferred<RunnerApi<E>, E>>();
  const runners: Runners<E> = (key) =>
    Effect.suspend(() => {
      const had = made.get(key);
      if (had !== undefined) return Deferred.await(had);
      const d = Deferred.makeUnsafe<RunnerApi<E>, E>();
      made.set(key, d);
      return make(key).pipe(
        Effect.onExit((exit) =>
          Effect.andThen(
            Effect.sync(() => {
              if (exit._tag === "Failure") made.delete(key);
            }),
            Deferred.done(d, exit),
          ),
        ),
      );
    });
  return { runners, keys: () => [...made.keys()] };
};
