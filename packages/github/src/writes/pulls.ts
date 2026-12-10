// Writes to a PR: `open_draft_pr`, `set_body`, `approve` and `dismiss_reviews_marked` in
// `crates/github/src/repo.rs`.
import type { PrNumber, RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { type GitHubError, GitHubFailed } from "../errors.ts";
import type { Api } from "../http/Api.ts";
import { arr, at, str, u64 } from "../wire/json.ts";
import { ok, writeError } from "./failure.ts";

type Api_ = Api["Service"];

/** The most pages of reviews read: 5000 reviews. */
const REVIEW_PAGES = 50;

/** Opens a draft PR from `head` into `base`. Sent once: a repeat would open a second PR. */
export const openDraftPr = (
  api: Api_,
  repo: RepoName,
  head: string,
  base: string,
  title: string,
  body: string,
): Effect.Effect<PrNumber, GitHubError> => {
  const what = `open a PR from ${head}`;
  return Effect.flatMap(
    api.request(
      "POST",
      `/repos/${repo.toString()}/pulls`,
      { head, base, title, body, draft: true },
      { retries: false },
    ),
    (res) => {
      if (!ok(res)) return Effect.fail(writeError(what, res));
      const number = u64(at(res.body, "number"));
      return number === undefined
        ? Effect.fail(new GitHubFailed({ reason: `${what}: PR number` }))
        : Effect.succeed(number);
    },
  );
};

/**
 * Sets the PR's description to `body`, exactly: what it keeps of the one before is the caller's.
 * Retried: setting it twice sets it once.
 */
export const setBody = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  body: string,
): Effect.Effect<void, GitHubError> =>
  Effect.asVoid(api.rest("PATCH", `/repos/${repo.toString()}/pulls/${number}`, { body }));

/** Approves the PR at `head` as the App. Sent once: a repeat would post a second review. */
export const approve = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  head: string,
  body: string,
): Effect.Effect<void, GitHubError> =>
  Effect.flatMap(
    api.request(
      "POST",
      `/repos/${repo.toString()}/pulls/${number}/reviews`,
      { commit_id: head, event: "APPROVE", body },
      { retries: false },
    ),
    (res) => (ok(res) ? Effect.void : Effect.fail(writeError(`approve #${number}`, res))),
  );

/**
 * Dismisses each request for changes whose body holds one of `marks`, reading the reviews page by
 * page. Retried: a dismissal is a PUT; a repeat of one that went through is refused, and the call
 * fails, but the next call finds that review dismissed and leaves it.
 */
export const dismissReviewsMarked = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  marks: ReadonlyArray<string>,
  message: string,
): Effect.Effect<number, GitHubError> =>
  Effect.gen(function* () {
    let dismissed = 0;
    for (let page = 1; ; page++) {
      const path = `/repos/${repo.toString()}/pulls/${number}/reviews?per_page=100&page=${page}`;
      const reviews = arr(yield* api.rest("GET", path));
      if (reviews === undefined) return yield* new GitHubFailed({ reason: `GET ${path}: reviews` });
      for (const r of reviews) {
        const id = u64(at(r, "id"));
        const state = str(at(r, "state"));
        if (id === undefined || state === undefined) {
          return yield* new GitHubFailed({ reason: `GET ${path}: a review's id or state` });
        }
        const body = str(at(r, "body")) ?? "";
        if (state !== "CHANGES_REQUESTED" || !marks.some((m) => body.includes(m))) continue;
        yield* api.rest(
          "PUT",
          `/repos/${repo.toString()}/pulls/${number}/reviews/${id}/dismissals`,
          { message, event: "DISMISS" },
        );
        dismissed++;
      }
      if (reviews.length < 100) return dismissed;
      if (page >= REVIEW_PAGES) {
        return yield* new GitHubFailed({ reason: `GET ${path}: more than ${REVIEW_PAGES} pages` });
      }
    }
  });
