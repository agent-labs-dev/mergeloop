// How long one call made for a user may take: `TIMEOUT` of `crates/github/src/setup.rs`, 30
// seconds, retries and redirects included. A person waits on these, and a session's check holds
// its session no longer than its deadline: a call must end well inside it.
import * as Effect from "effect/Effect";
import { GitHubFailed } from "../errors.ts";

export const USER_CALL_TIMEOUT_MS = 30_000;

/** `self`, failing as `what: timed out after 30s` once it has taken `USER_CALL_TIMEOUT_MS`. */
export const withUserTimeout =
  (what: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | GitHubFailed, R> =>
    Effect.timeoutOrElse(self, {
      duration: USER_CALL_TIMEOUT_MS,
      orElse: () => Effect.fail(new GitHubFailed({ reason: `${what}: timed out after 30s` })),
    });
