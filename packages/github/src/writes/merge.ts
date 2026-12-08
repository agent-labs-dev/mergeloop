// Merging a PR through GitHub's asynchronous merge API, the only one GitHub offers for a stacked
// PR: `merge`, `request_merge` and `merge_commit` in `crates/github/src/repo.rs`.
//
// Differs on purpose: the Rust polls a pending merge every 2 seconds inside the call. Here
// `merge` is one request and `mergeStatus` one poll, each settled the same way.
import type { PrNumber, RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { type GitHubError, GitHubFailed } from "../errors.ts";
import { type Api, statusError } from "../http/Api.ts";
import type { MergeOutcome } from "../pullRequest.ts";
import { mergedAs } from "../reads/repo.ts";
import { at, type Json, show, str } from "../wire/json.ts";

type Api_ = Api["Service"];

/**
 * GitHub's reason for not merging, from an error body or a failed result, without its full stop:
 * the ejection's sentence ends with one.
 */
export const rejection = (body: Json): string =>
  (str(at(body, "details", "message")) ?? str(at(body, "message")) ?? "not mergeable").replace(
    /\.+$/,
    "",
  );

/** The merge commit of a PR that merged before this request. */
const mergeCommit = (api: Api_, repo: RepoName, number: PrNumber) =>
  Effect.flatMap(api.rest("GET", `/repos/${repo.toString()}/pulls/${number}`), (pr) => {
    const sha = str(at(pr, "merge_commit_sha"));
    return sha === undefined
      ? Effect.fail(new GitHubFailed({ reason: `merge #${number}: merge commit` }))
      : Effect.succeed(sha);
  });

/** What a merge result's `status` says. */
const byStatus = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  result: Json,
): Effect.Effect<MergeOutcome, GitHubError> => {
  switch (str(at(result, "status"))) {
    case "merged": {
      const sha = str(at(result, "details", "sha"));
      // Merged before this request: the PR has its merge commit.
      return sha !== undefined
        ? Effect.succeed({ kind: "merged", sha })
        : Effect.map(mergeCommit(api, repo, number), (s) => ({ kind: "merged", sha: s }));
    }
    case "failed":
      return Effect.succeed({ kind: "rejected", reason: rejection(result) });
    // `direct_merge` never queues, so this is not a merge MergeLoop asked for.
    case "enqueued":
      return Effect.succeed({ kind: "rejected", reason: "the PR is in GitHub's merge queue" });
    case "pending": {
      const uuid = str(at(result, "details", "uuid"));
      return uuid === undefined
        ? Effect.fail(new GitHubFailed({ reason: `merge #${number}: pending merge uuid` }))
        : Effect.succeed({ kind: "pending", uuid });
    }
    default:
      return Effect.fail(
        new GitHubFailed({ reason: `merge #${number}: unexpected result ${show(result)}` }),
      );
  }
};

/**
 * An answer, settled: a merge can go through though GitHub says otherwise (a reply lost in a
 * 502, a retry that found it merged already, a merge GitHub reported failed after it applied),
 * so before `rejected` or a failure, whether the PR merged at `sha` decides. A rate limit is
 * passed on as it is: a request to check would meet it too.
 */
const settle = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  sha: string,
  answered: Result.Result<MergeOutcome, GitHubError>,
): Effect.Effect<MergeOutcome, GitHubError> =>
  Effect.gen(function* () {
    if (Result.isSuccess(answered) && answered.success.kind !== "rejected") return answered.success;
    if (Result.isFailure(answered) && answered.failure._tag === "GitHubRateLimited") {
      return yield* answered.failure;
    }
    const merged = yield* mergedAs(api, repo, number, sha);
    if (Option.isSome(merged)) return { kind: "merged", sha: merged.value } as const;
    return Result.isSuccess(answered) ? answered.success : yield* answered.failure;
  });

/**
 * Asks GitHub to merge PR `number` at `sha` with `method`. Retried: a PUT, and a repeat of a
 * merge that went through is answered as one that cannot, which `settle` reads as merged.
 */
export const merge = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  sha: string,
  method: string,
): Effect.Effect<MergeOutcome, GitHubError> =>
  Effect.gen(function* () {
    const path = `/repos/${repo.toString()}/pulls/${number}/merge-async`;
    // GitHub bypasses rules only when asked (`bypass_rules`): MergeLoop never asks.
    const answered = yield* api
      .request("PUT", path, { sha, merge_method: method, merge_action: "direct_merge" })
      .pipe(
        Effect.flatMap((res): Effect.Effect<MergeOutcome, GitHubError> => {
          switch (res.status) {
            case 200:
            case 202:
            case 409:
              return byStatus(api, repo, number, res.body);
            case 400:
            case 405:
            case 422:
              return Effect.succeed({ kind: "rejected", reason: rejection(res.body) });
            default:
              return Effect.fail(statusError(`merge #${number}`, res));
          }
        }),
        Effect.result,
      );
    return yield* settle(api, repo, number, sha, answered);
  });

/** Asks once how the pending merge `uuid` went. Retried: a read. */
export const mergeStatus = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  sha: string,
  uuid: string,
): Effect.Effect<MergeOutcome, GitHubError> =>
  Effect.gen(function* () {
    const answered = yield* api
      .rest("GET", `/repos/${repo.toString()}/pulls/${number}/merge-async/${uuid}`)
      .pipe(
        Effect.flatMap((result) => byStatus(api, repo, number, result)),
        Effect.result,
      );
    return yield* settle(api, repo, number, sha, answered);
  });
