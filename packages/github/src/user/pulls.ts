// The open PRs of a repo as the user reads them: `open_pull_requests` of
// `crates/github/src/repo.rs`, which `list_open_pulls` sends with the caller's own token, so each
// caller spends their own rate limit.
import type { RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import type * as Redacted from "effect/Redacted";
import { GitHubFailed } from "../errors.ts";
import { SUMMARY_FIELDS } from "../graphql/queries.ts";
import { githubRequest, isSuccess, jsonOf, sendText } from "../http/transport.ts";
import type { PullRequest } from "../pullRequest.ts";
import * as J from "../wire/json.ts";
import { readPullRequest } from "../wire/pullRequestNode.ts";
import { GitHubForbidden, GitHubRevoked, type UserError } from "./errors.ts";
import { withUserTimeout } from "./timeout.ts";

/**
 * The Rust's query, byte for byte but for one field: the repository's id (`databaseId`), so a
 * caller joins the PRs to the repo GitHub answered for, by id. GitHub's cost of a query depends on
 * its lists, which are the Rust's.
 */
export const OPEN_PULLS_QUERY = `query($owner: String!, $name: String!, $limit: Int!) {
              repository(owner: $owner, name: $name) {
                databaseId
                pullRequests(states: OPEN, first: $limit, orderBy: { field: UPDATED_AT, direction: DESC }) {
                  nodes { ${SUMMARY_FIELDS} }
                }
              }
            }`;

/** A repo's open PRs, and the id of the repo GitHub answered for, by its name then. */
export interface OpenPulls {
  readonly repoId: number;
  readonly pulls: ReadonlyArray<PullRequest>;
}

/**
 * `repo`'s open PRs, updated last first, at most `limit`, as the user reads them, with the repo's
 * id: 401
 * `GitHubRevoked`, a 403 or 429 that is no rate limit `GitHubForbidden`, any other failure or a
 * GraphQL error `GitHubFailed`.
 *
 * Requests: 1.
 */
export const openPullRequests = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  repo: RepoName,
  limit: number,
): Effect.Effect<OpenPulls, UserError> =>
  Effect.gen(function* () {
    const what = "POST /graphql open pull requests";
    const body = {
      query: OPEN_PULLS_QUERY,
      variables: { owner: repo.owner, name: repo.name, limit },
    };
    const sent = yield* sendText(
      client,
      what,
      Effect.succeed(githubRequest("POST", "/graphql", token, body)),
      { retries: false },
    ).pipe(withUserTimeout(what));
    if (sent.status === 401) return yield* new GitHubRevoked();
    if (sent.status === 403 || sent.status === 429) {
      return yield* new GitHubForbidden({ status: sent.status, body: sent.body });
    }
    if (!isSuccess(sent.status)) {
      return yield* new GitHubFailed({ reason: `${what}: ${sent.status}` });
    }
    const json = (yield* jsonOf(what, sent)).body;
    const errors = J.arr(J.at(json, "errors"));
    if (errors !== undefined && errors.length > 0) {
      return yield* new GitHubFailed({
        reason: `${what}: ${JSON.stringify(errors).slice(0, 200)}`,
      });
    }
    const repoId = J.u64(J.at(json, "data", "repository", "databaseId"));
    const nodes = J.arr(J.at(json, "data", "repository", "pullRequests", "nodes"));
    if (nodes === undefined || repoId === undefined)
      return yield* new GitHubFailed({ reason: `${what}: no repository or pull requests` });
    const pulls = yield* Effect.try({
      try: () => nodes.map((n) => readPullRequest(n)),
      catch: (e) => new GitHubFailed({ reason: `${what}: ${String(e)}` }),
    });
    return { repoId, pulls };
  });
