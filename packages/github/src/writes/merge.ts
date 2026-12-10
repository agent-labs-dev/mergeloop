// Merging a PR through GitHub's asynchronous merge API, the only one GitHub offers for a stacked
// PR: `merge`, `request_merge` and `merge_commit` in `crates/github/src/repo.rs`.
//
// Differs on purpose: the Rust polls a pending merge every 2 seconds inside the call. Here
// `merge` is one request and `mergeStatus` one poll, each settled the same way.
import type { PrNumber, RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { type GitHubError, GitHubFailed, isBudgetExceeded, scrubUrls } from "../errors.ts";
import { type Api, statusError } from "../http/Api.ts";
import type { MergeOutcome } from "../pullRequest.ts";
import { at, type Json, show, str } from "../wire/json.ts";

type Api_ = Api["Service"];

/**
 * GitHub's reason for not merging, from an error body or a failed result, without its full stop:
 * the ejection's sentence ends with one.
 */
export const rejection = (body: Json): string =>
  scrubUrls(
    (str(at(body, "details", "message")) ?? str(at(body, "message")) ?? "not mergeable").replace(
      /\.+$/,
      "",
    ),
  );

/**
 * What an answer says, before the PR settles it: an outcome but `merged`, or `said merged`, only
 * GitHub's word of a merge of whatever head, which the PR confirms or not.
 */
type Said = Exclude<MergeOutcome, { readonly kind: "merged" }> | { readonly kind: "saidMerged" };

/** What a result's `status` says. */
const byStatus = (number: PrNumber, result: Json): Effect.Effect<Said, GitHubError> => {
  switch (str(at(result, "status"))) {
    case "merged":
      return Effect.succeed({ kind: "saidMerged" });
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

/** What the PR says of a merge at `sha`: whether it merged at that head, and its merge commit. */
const mergedAtHead = (api: Api_, repo: RepoName, number: PrNumber, sha: string) =>
  Effect.map(api.rest("GET", `/repos/${repo.toString()}/pulls/${number}`), (pr) => ({
    atHead: at(pr, "merged") === true && at(pr, "head", "sha") === sha,
    commit: str(at(pr, "merge_commit_sha")),
  }));

/**
 * An answer, settled by the PR, the one rule: whatever GitHub answered, `merged` is returned only
 * once the PR shows it merged at head `sha`, with the PR's merge commit. So:
 * - `merged`, `rejected`, or a failure: the PR is read. Merged at `sha` with its commit is
 *   `merged`; merged at `sha` before GitHub has its commit is a failure, transient, never
 *   `rejected`. Else `rejected` stays, a failure stays, and a `merged` of another head fails.
 * - `pending` is returned as it is: `mergeStatus` settles it in its turn.
 * - A rate limit and a spent budget are passed on unread: a request would meet them too.
 */
const settle = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  sha: string,
  answered: Result.Result<Said, GitHubError>,
): Effect.Effect<MergeOutcome, GitHubError> =>
  Effect.gen(function* () {
    if (Result.isSuccess(answered) && answered.success.kind === "pending") return answered.success;
    if (
      Result.isFailure(answered) &&
      (answered.failure._tag === "GitHubRateLimited" || isBudgetExceeded(answered.failure))
    ) {
      return yield* answered.failure;
    }
    const pr = yield* mergedAtHead(api, repo, number, sha);
    if (pr.atHead) {
      if (pr.commit !== undefined) return { kind: "merged", sha: pr.commit } as const;
      return yield* new GitHubFailed({
        reason: `merge #${number}: merged at ${sha}, but GitHub has no merge commit for it yet`,
      });
    }
    if (Result.isFailure(answered)) return yield* answered.failure;
    if (answered.success.kind === "rejected") return answered.success;
    return yield* new GitHubFailed({
      reason: `merge #${number}: GitHub says it merged, but the PR shows no merge at ${sha}`,
    });
  });

/**
 * Asks GitHub to merge PR `number` at `sha` with `method`. `merged` guarantees the PR shows it
 * merged at head `sha`, and gives the PR's merge commit: GitHub's own `merged` is never taken on
 * its word, as a 200 or a 409 may answer of an earlier merge. Retried: a PUT, and a repeat of a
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
        Effect.flatMap((res): Effect.Effect<Said, GitHubError> => {
          switch (res.status) {
            case 200:
            case 202:
            case 409:
              return byStatus(number, res.body);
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

/**
 * Asks once how the pending merge `uuid` went, with `merge`'s answers, settled the same way: the
 * uuid may be of another head's merge, as a 409 hands out, so its `merged` is confirmed too.
 * Retried: a read.
 */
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
        Effect.flatMap((result) => byStatus(number, result)),
        Effect.result,
      );
    return yield* settle(api, repo, number, sha, answered);
  });
