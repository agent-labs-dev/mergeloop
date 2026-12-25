// Writes to a PR: `open_draft_pr`, `set_body`, `approve` and `dismiss_reviews_marked` in
// `crates/github/src/repo.rs`.
import { type PrNumber, type RepoName, Str } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import type { App } from "../auth/Tokens.ts";
import { type GitHubError, GitHubFailed } from "../errors.ts";
import { type Api, statusError } from "../http/Api.ts";
import { part } from "../http/paths.ts";
import { arr, at, type Json, str, u64 } from "../wire/json.ts";
import { ok, writeError } from "./failure.ts";

type Api_ = Api["Service"];

/** The most pages of reviews read: 5000 reviews. */
const REVIEW_PAGES = 50;

/** Whether a review's or a PR's author, as REST gives it, is this App's bot: GitHub's logins ignore case. */
const byOurBot = (app: App["Service"], item: Json): Effect.Effect<boolean, GitHubError> =>
  at(item, "user", "type") !== "Bot"
    ? Effect.succeed(false)
    : Effect.map(app.botLogin, (bot) =>
        Str.eqIgnoreAsciiCase(str(at(item, "user", "login")) ?? "", bot),
      );

/**
 * Opens a draft PR from `head` into `base`. Sent once, but a repeat after a lost reply is whole:
 * GitHub refuses a second PR for the same head and base (422, "A pull request already exists"),
 * and the open one is the answer, if it is the one this would have opened: by this App's bot, a
 * draft, with `title`. Anything else, as a person's PR from that branch, fails the call: the
 * queue would label it, move it, and close it with its branch. The open PR costs one request,
 * and the bot's login one, once.
 */
export const openDraftPr = (
  api: Api_,
  app: App["Service"],
  repo: RepoName,
  head: string,
  base: string,
  title: string,
  body: string,
): Effect.Effect<PrNumber, GitHubError> =>
  Effect.gen(function* () {
    const what = `open a PR from ${head}`;
    const res = yield* api.request(
      "POST",
      `/repos/${repo.toString()}/pulls`,
      { head, base, title, body, draft: true },
      { retries: false },
    );
    if (ok(res)) {
      const number = u64(at(res.body, "number"));
      if (number === undefined) return yield* new GitHubFailed({ reason: `${what}: PR number` });
      return number;
    }
    const exists =
      res.status === 422 &&
      (arr(at(res.body, "errors")) ?? []).some((e) =>
        (str(at(e, "message")) ?? "").startsWith("A pull request already exists"),
      );
    if (!exists) return yield* writeError(what, res);
    const query = `state=open&head=${yield* part(`${repo.owner}:${head}`, "a branch")}&base=${yield* part(base, "a branch")}&per_page=1`;
    const open = at(yield* api.rest("GET", `/repos/${repo.toString()}/pulls?${query}`), 0);
    const number = u64(at(open, "number"));
    const ours =
      number !== undefined &&
      at(open, "draft") === true &&
      at(open, "title") === title &&
      (yield* byOurBot(app, open));
    if (!ours) {
      return yield* new GitHubFailed({
        reason: `${what}: a PR from ${head} into ${base} is open, and it is not one MergeLoop opened`,
      });
    }
    return number;
  });

/**
 * Sets the PR's description to `body`, exactly: what it keeps of the one before is the caller's.
 * Retried: setting it twice sets it once. A caller repeating it later, after a lost reply, writes
 * over whatever the author changed in between: it reads the body again (`prBody`) first.
 */
export const setBody = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  body: string,
): Effect.Effect<void, GitHubError> =>
  Effect.asVoid(api.rest("PATCH", `/repos/${repo.toString()}/pulls/${number}`, { body }));

/**
 * Approves the PR at `head` as the App. Sent once: a repeat would post a second review. A caller
 * repeating it after a lost reply reads the PR first, and skips it if MergeLoop's approval is
 * there (`PullRequest.approvedByViewer`), as the Rust queue does.
 */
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
 * Dismisses each request for changes that MergeLoop made, its author this App's bot, whose body
 * holds one of `marks`, reading the reviews page by page. Differs on purpose: the Rust checked
 * only the body, and dismissed a person's review that quotes a mark.
 *
 * The bot's login costs one request, `GET /app`, the first time a review is a candidate, then
 * none for the layer's life. A dismissal GitHub refuses (422) is read again: dismissed already, as
 * by a repeat after a lost reply, it counts, and the rest are dismissed. Retried: a PUT.
 */
export const dismissReviewsMarked = (
  api: Api_,
  app: App["Service"],
  repo: RepoName,
  number: PrNumber,
  marks: ReadonlyArray<string>,
  message: string,
): Effect.Effect<number, GitHubError> =>
  Effect.gen(function* () {
    let dismissed = 0;
    const reviews = `/repos/${repo.toString()}/pulls/${number}/reviews`;
    for (let page = 1; ; page++) {
      const path = `${reviews}?per_page=100&page=${page}`;
      const listed = arr(yield* api.rest("GET", path));
      if (listed === undefined) return yield* new GitHubFailed({ reason: `GET ${path}: reviews` });
      for (const r of listed) {
        const id = u64(at(r, "id"));
        const state = str(at(r, "state"));
        if (id === undefined || state === undefined) {
          return yield* new GitHubFailed({ reason: `GET ${path}: a review's id or state` });
        }
        const body = str(at(r, "body")) ?? "";
        if (state !== "CHANGES_REQUESTED" || !marks.some((m) => body.includes(m))) continue;
        // The cheap condition first: the bot's login is read only for a bot's review.
        if (!(yield* byOurBot(app, r))) continue;
        const res = yield* api.request("PUT", `${reviews}/${id}/dismissals`, {
          message,
          event: "DISMISS",
        });
        if (!ok(res)) {
          const now = res.status === 422 ? yield* api.rest("GET", `${reviews}/${id}`) : null;
          if (str(at(now, "state")) !== "DISMISSED") {
            return yield* statusError(`dismiss review ${id}`, res);
          }
        }
        dismissed++;
      }
      if (listed.length < 100) return dismissed;
      if (page >= REVIEW_PAGES) {
        return yield* new GitHubFailed({ reason: `GET ${path}: more than ${REVIEW_PAGES} pages` });
      }
    }
  });
