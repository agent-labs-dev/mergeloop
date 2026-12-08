// Branches: `create_branch`, `delete_branch`, `fast_forward_branch` and `merge_into_branch` in
// `crates/github/src/repo.rs`.
import type { RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type GitHubError, GitHubFailed } from "../errors.ts";
import { type Api, statusError } from "../http/Api.ts";
import type { BranchMerge } from "../pullRequest.ts";
import { at, str } from "../wire/json.ts";
import { ok, writeError } from "./failure.ts";

type Api_ = Api["Service"];

/**
 * Creates `branch` at `sha`. Sent once: a repeat of one that went through is refused (422,
 * the ref exists), which would read as a failure.
 */
export const createBranch = (
  api: Api_,
  repo: RepoName,
  branch: string,
  sha: string,
): Effect.Effect<void, GitHubError> => {
  const what = `create branch ${branch}`;
  return Effect.flatMap(
    api.request(
      "POST",
      `/repos/${repo.toString()}/git/refs`,
      { ref: `refs/heads/${branch}`, sha },
      { retries: false },
    ),
    (res) => (ok(res) ? Effect.void : Effect.fail(writeError(what, res))),
  );
};

/**
 * Deletes `branch`, if it is there: one gone already (404, 422) succeeds. Retried: deleting a
 * branch deleted is that success.
 */
export const deleteBranch = (
  api: Api_,
  repo: RepoName,
  branch: string,
): Effect.Effect<void, GitHubError> =>
  Effect.flatMap(
    api.request("DELETE", `/repos/${repo.toString()}/git/refs/heads/${branch}`),
    (res) =>
      ok(res) || res.status === 404 || res.status === 422
        ? Effect.void
        : Effect.fail(statusError(`delete branch ${branch}`, res)),
  );

/**
 * Moves `branch` forward to `sha`, never by force. Retried: moving it to where it is succeeds.
 */
export const fastForwardBranch = (
  api: Api_,
  repo: RepoName,
  branch: string,
  sha: string,
): Effect.Effect<void, GitHubError> =>
  Effect.asVoid(
    api.rest("PATCH", `/repos/${repo.toString()}/git/refs/heads/${branch}`, { sha, force: false }),
  );

/**
 * Merges `head` into `branch` with a merge commit: 201 is the merge, 409 (they conflict) and 204
 * (`branch` has `head`) none. Sent once: a repeat of one that went through answers 204, which
 * would lose the merge made.
 */
export const mergeIntoBranch = (
  api: Api_,
  repo: RepoName,
  branch: string,
  head: string,
  message: string,
): Effect.Effect<Option.Option<BranchMerge>, GitHubError> => {
  const what = `merge ${head} into ${branch}`;
  return Effect.flatMap(
    api.request(
      "POST",
      `/repos/${repo.toString()}/merges`,
      { base: branch, head, commit_message: message },
      { retries: false },
    ),
    (res): Effect.Effect<Option.Option<BranchMerge>, GitHubError> => {
      if (res.status === 409 || res.status === 204) return Effect.succeed(Option.none());
      if (res.status !== 201) return Effect.fail(writeError(what, res));
      const sha = str(at(res.body, "sha"));
      const tree = str(at(res.body, "commit", "tree", "sha"));
      return sha === undefined || tree === undefined
        ? Effect.fail(new GitHubFailed({ reason: `${what}: merge sha or tree` }))
        : Effect.succeed(Option.some({ sha, tree }));
    },
  );
};
