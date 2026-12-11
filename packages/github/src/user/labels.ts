// A PR's labels changed as the user, so GitHub checks that they may: `add_labels` and
// `remove_label` of `AsUser` in `crates/github/src/setup.rs`, through `user_write`. A 401 is
// `GitHubRevoked`; a used up rate limit `GitHubRateLimited`, which the transport raises; any other
// 403, or a 429, `GitHubForbidden`, the Rust's `Refused`.
//
// Sent once, as the Rust's: no retry of a 5xx. Repeating either is harmless (a label put on twice
// is on once; one taken off twice is a 404, which succeeds), so a caller may send it again.
import type { RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import type * as Redacted from "effect/Redacted";
import { GitHubFailed } from "../errors.ts";
import { part } from "../http/paths.ts";
import { githubRequest, isSuccess, type Method, sendText } from "../http/transport.ts";
import type * as J from "../wire/json.ts";
import { repoPath } from "./asUser.ts";
import { GitHubForbidden, GitHubRevoked, type UserError } from "./errors.ts";
import { withUserTimeout } from "./timeout.ts";

/** A write as the user: 401 `GitHubRevoked`, a 403 or 429 that is no rate limit `GitHubForbidden`. */
const write = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  method: Method,
  path: string,
  body?: J.Json,
): Effect.Effect<number, UserError> =>
  Effect.gen(function* () {
    const what = `${method} ${path}`;
    const sent = yield* sendText(
      client,
      what,
      Effect.succeed(githubRequest(method, path, token, body)),
      { retries: false },
    ).pipe(withUserTimeout(what));
    if (sent.status === 401) return yield* new GitHubRevoked();
    if (sent.status === 403 || sent.status === 429) {
      return yield* new GitHubForbidden({ status: sent.status, body: sent.body });
    }
    return sent.status;
  });

const pathOf = (repo: RepoName): Effect.Effect<string, GitHubFailed> => {
  const path = repoPath(repo);
  return path === undefined
    ? Effect.fail(new GitHubFailed({ reason: `${repo.toString()}: not a repo GitHub can have` }))
    : Effect.succeed(path);
};

/**
 * Puts `labels` on PR `number` as the user: triage access. Any other non-2xx fails it.
 *
 * Requests: 1.
 */
export const addLabels = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  repo: RepoName,
  number: number,
  labels: ReadonlyArray<string>,
): Effect.Effect<void, UserError> =>
  Effect.gen(function* () {
    const path = `${yield* pathOf(repo)}/issues/${number}/labels`;
    const status = yield* write(client, token, "POST", path, { labels: [...labels] });
    if (!isSuccess(status)) {
      return yield* new GitHubFailed({ reason: `POST ${path}: ${status}` });
    }
  });

/**
 * Takes `label` off PR `number` as the user. One the PR does not have (404) succeeds.
 *
 * Requests: 1.
 */
export const removeLabel = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  repo: RepoName,
  number: number,
  label: string,
): Effect.Effect<void, UserError> =>
  Effect.gen(function* () {
    const path = `${yield* pathOf(repo)}/issues/${number}/labels/${yield* part(label, "a label")}`;
    const status = yield* write(client, token, "DELETE", path);
    if (status !== 404 && !isSuccess(status)) {
      return yield* new GitHubFailed({ reason: `DELETE ${path}: ${status}` });
    }
  });
