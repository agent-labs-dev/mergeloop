// How many HTTP requests a call made: every attempt the transport sends counts, retries and token
// mints too, as each is a subrequest against a Worker's limit. The counter is read from the
// calling fiber's context at each request, so a caller measures a call, or a whole invocation, by
// providing its own around it; outside one, a process-wide counter counts.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export interface Counter {
  count: number;
}

export const RequestCount = Context.Reference<Counter>("@mergeloop/github/RequestCount", {
  defaultValue: () => ({ count: 0 }),
});

/** Counts one request sent. */
export const countOne: Effect.Effect<void> = RequestCount.useSync((c) => {
  c.count += 1;
});

/**
 * Runs `self`, and says how many requests it made. To count a call that fails too, provide a
 * `Counter` of your own: `Effect.provideService(RequestCount, counter)`.
 */
export const countRequests = <A, E, R>(
  self: Effect.Effect<A, E, R>,
): Effect.Effect<readonly [A, number], E, R> =>
  Effect.suspend(() => {
    const counter: Counter = { count: 0 };
    return self.pipe(
      Effect.map((a) => [a, counter.count] as const),
      Effect.provideService(RequestCount, counter),
    );
  });
