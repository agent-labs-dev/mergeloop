// The one comment per PR MergeLoop keeps up to date: `sticky_comment` in
// `crates/github/src/repo.rs`, with the id the caller kept.
import type { PrNumber, RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type GitHubError, GitHubFailed } from "../errors.ts";
import { type Api, statusError } from "../http/Api.ts";
import { arr, at, type Json, str, u64 } from "../wire/json.ts";
import { ok, writeError } from "./failure.ts";

type Api_ = Api["Service"];

/** Marks the one comment per PR that MergeLoop keeps up to date. */
export const STICKY_MARKER = "<!-- mergeloop:status -->";
/** The mark of the comment MergeLoop kept as Mergepatrol, which it edits on and on. */
export const LEGACY_STICKY_MARKER = "<!-- mergepatrol:status -->";

/** The most pages of comments searched for the marker: 5000 comments. */
const COMMENT_PAGES = 50;

/** Whether a comment is MergeLoop's status comment: a bot's, starting with the marker. */
const ours = (c: Json): boolean => {
  const body = str(at(c, "body"));
  return (
    at(c, "user", "type") === "Bot" &&
    body !== undefined &&
    (body.startsWith(STICKY_MARKER) || body.startsWith(LEGACY_STICKY_MARKER))
  );
};

/**
 * Writes the status comment and returns its id:
 * - With `known`: reads that comment (it is there, a bot's, with the marker, on this PR) and
 *   edits it. A listing that does not show a comment just posted yet cannot make a second.
 * - Else, or when `known` is gone or not MergeLoop's: the comments oldest first, page by page,
 *   until the first with the marker, which it edits; with none, it posts one.
 * Editing is retried, as setting a body twice sets it once. Posting is sent once: a repeat would
 * post a second comment. The caller stores the returned id at once, and passes it as `known`:
 * one window remains, a post whose reply was lost, and a repeat whose listing does not show it
 * yet, which posts a second.
 */
export const stickyComment = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  text: string,
  known: Option.Option<number>,
): Effect.Effect<number, GitHubError> =>
  Effect.gen(function* () {
    const body = `${STICKY_MARKER}\n${text}`;
    const edit = (id: number) =>
      api.request("PATCH", `/repos/${repo.toString()}/issues/comments/${id}`, { body });
    if (Option.isSome(known)) {
      const id = known.value;
      const read = yield* api.request("GET", `/repos/${repo.toString()}/issues/comments/${id}`);
      const onThisPr = str(at(read.body, "issue_url"))?.endsWith(`/issues/${number}`) ?? false;
      if (ok(read) && ours(read.body) && onThisPr) {
        const edited = yield* edit(id);
        if (ok(edited)) return id;
        // Deleted since it was read: look for another, or post.
        if (edited.status !== 404) return yield* statusError(`edit comment ${id}`, edited);
      } else if (!ok(read) && read.status !== 404) {
        return yield* statusError(`read comment ${id}`, read);
      }
    }
    for (let page = 1; ; page++) {
      const path = `/repos/${repo.toString()}/issues/${number}/comments?per_page=100&page=${page}`;
      const comments = arr(yield* api.rest("GET", path));
      if (comments === undefined) {
        return yield* new GitHubFailed({ reason: `GET ${path}: comments` });
      }
      const mine = u64(at(comments.find(ours), "id"));
      if (mine !== undefined) {
        const edited = yield* edit(mine);
        if (!ok(edited)) return yield* statusError(`edit comment ${mine}`, edited);
        return mine;
      }
      if (comments.length < 100) break;
      if (page >= COMMENT_PAGES) {
        return yield* new GitHubFailed({ reason: `GET ${path}: more than ${COMMENT_PAGES} pages` });
      }
    }
    const posted = yield* api.request(
      "POST",
      `/repos/${repo.toString()}/issues/${number}/comments`,
      { body },
      { retries: false },
    );
    if (!ok(posted)) return yield* writeError(`comment on #${number}`, posted);
    const id = u64(at(posted.body, "id"));
    if (id === undefined) {
      return yield* new GitHubFailed({ reason: `comment on #${number}: comment id` });
    }
    return id;
  });
