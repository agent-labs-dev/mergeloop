// How many HTTP requests a call made: every request the transport sends counts, a retry, a
// redirect hop and a token mint too, as each is a subrequest a Worker is charged for. The
// counter is read from the calling fiber's context at each request, so a caller measures a call,
// or a whole invocation, by providing its own around it; outside one, a process-wide counter
// counts, without a limit.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { GitHubBudgetExceeded } from "../errors.ts";

export interface Counter {
  count: number;
  /** The most requests allowed: the one past it is not sent, and the call fails at once. */
  readonly limit?: number;
}

export const RequestCount = Context.Reference<Counter>("@mergeloop/github/RequestCount", {
  defaultValue: () => ({ count: 0 }),
});

/** Counts one request about to go out, or fails if the counter's limit is reached. */
export const countOne: Effect.Effect<void, GitHubBudgetExceeded> = RequestCount.use((c) => {
  if (c.limit !== undefined && c.count >= c.limit) {
    return Effect.fail(new GitHubBudgetExceeded(c.limit));
  }
  c.count += 1;
  return Effect.void;
});

/** Fails if the next request would pass the limit: checked before waiting to retry. */
export const ensureBudget: Effect.Effect<void, GitHubBudgetExceeded> = RequestCount.use((c) =>
  c.limit !== undefined && c.count >= c.limit
    ? Effect.fail(new GitHubBudgetExceeded(c.limit))
    : Effect.void,
);

/**
 * Runs `self`, and says how many requests it made. With `limit`, the request past it fails the
 * call with `GitHubBudgetExceeded` instead of going out. To count a call that fails too, provide
 * a `Counter` of your own: `Effect.provideService(RequestCount, counter)`.
 */
export const countRequests = <A, E, R>(
  self: Effect.Effect<A, E, R>,
  options?: { readonly limit?: number },
): Effect.Effect<readonly [A, number], E | GitHubBudgetExceeded, R> =>
  Effect.suspend(() => {
    const counter: Counter = { count: 0, limit: options?.limit };
    return self.pipe(
      Effect.map((a) => [a, counter.count] as const),
      Effect.provideService(RequestCount, counter),
    );
  });
