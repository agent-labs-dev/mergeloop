// Merging a PR through GitHub's asynchronous merge API, the only one GitHub offers for a stacked
// PR: `merge`, `request_merge` and `merge_commit` in `crates/github/src/repo.rs`.
//
// Differs on purpose: the Rust polls a pending merge every 2 seconds inside the call. Here
// `merge` is one request and `mergeStatus` one poll, each settled the same way.
import type { PrNumber, RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { type GitHubError, GitHubFailed, isBudgetExceeded } from "../errors.ts";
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

/**
 * What an answer says, before the check: an outcome, or `unconfirmed`, a merge GitHub reports
 * that nothing ties to the head asked for, which only `mergedAs` can confirm.
 */
type Answer = MergeOutcome | { readonly kind: "unconfirmed" };

/**
 * What a merge result's `status` says. `tied` is whether the result answers this merge: one of
 * the PUT, which carried `sha` and so merges only that head, or of the poll of its uuid. A 409's
 * result is of a merge already there, which may be of another head.
 */
const byStatus = (
  number: PrNumber,
  result: Json,
  tied: boolean,
): Effect.Effect<Answer, GitHubError> => {
  switch (str(at(result, "status"))) {
    case "merged": {
      const sha = str(at(result, "details", "sha"));
      // Merged before this request, or by a merge not tied to it: the PR says at which head.
      return tied && sha !== undefined
        ? Effect.succeed({ kind: "merged", sha })
        : Effect.succeed({ kind: "unconfirmed" });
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
 * so before `rejected` or a failure, whether the PR merged at `sha` decides; and a merge not tied
 * to `sha` counts only once the PR shows it merged at `sha`, with its merge commit. A rate limit
 * and a spent budget are passed on as they are: a request to check would meet them too.
 */
const settle = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  sha: string,
  answered: Result.Result<Answer, GitHubError>,
): Effect.Effect<MergeOutcome, GitHubError> =>
  Effect.gen(function* () {
    if (Result.isSuccess(answered)) {
      const a = answered.success;
      if (a.kind === "merged" || a.kind === "pending") return a;
    } else if (
      answered.failure._tag === "GitHubRateLimited" ||
      isBudgetExceeded(answered.failure)
    ) {
      return yield* answered.failure;
    }
    const merged = yield* mergedAs(api, repo, number, sha);
    if (Option.isSome(merged)) return { kind: "merged", sha: merged.value } as const;
    if (Result.isFailure(answered)) return yield* answered.failure;
    if (answered.success.kind === "rejected") return answered.success;
    return yield* new GitHubFailed({
      reason: `merge #${number}: GitHub says it merged, but the PR shows no merge at ${sha}`,
    });
  });

/**
 * Asks GitHub to merge PR `number` at `sha` with `method`. `merged` guarantees the PR merged at
 * head `sha`, and gives its merge commit: GitHub's sha for an answer to this PUT, which merges
 * only head `sha`; else the PR's own, read only when the PR shows it merged at `sha`. Retried: a
 * PUT, and a repeat of a merge that went through is answered as one that cannot, which `settle`
 * reads as merged.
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
        Effect.flatMap((res): Effect.Effect<Answer, GitHubError> => {
          switch (res.status) {
            case 200:
            case 202:
              return byStatus(number, res.body, true);
            case 409:
              return byStatus(number, res.body, false);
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
 * Asks once how the pending merge `uuid` went, with `merge`'s answers and guarantee: the uuid is
 * of a merge that asked for head `sha`. Retried: a read.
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
        Effect.flatMap((result) => byStatus(number, result, true)),
        Effect.result,
      );
    return yield* settle(api, repo, number, sha, answered);
  });
