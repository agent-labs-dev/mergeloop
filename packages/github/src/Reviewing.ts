// What the agent's review reads and writes of a PR on GitHub, as one installation:
// `threads_marked`, `files_changed`, `can_write`, `review_lines`, `reply_in_thread`,
// `resolve_thread`, `request_reviewers` and `comment` of `crates/github/src/repo.rs`, and the code
// owners as the Rust's `codeowners` (`crates/mergepatrol/src/review.rs`) finds them. And what the
// post of a review reads, which the Rust did not: every thread with each comment and whether this
// App wrote it (`threadComments`), the bodies of this App's reviews (`ourReviews`), and the PR's
// first file (`firstFile`).
//
// Retries follow `writes/index.ts`: a review, a reply and a comment are each posted once, as a
// repeat would post them twice; resolving a thread and asking for reviewers set a state, and are
// retried.
//
// Its own service, not more methods of `GitHub`: the queue's interface stays as it is, and what
// reviews asks for this alone.
import { type PrNumber, type RepoName, Str } from "@mergeloop/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { App } from "./auth/Tokens.ts";
import * as CodeOwners from "./codeOwners.ts";
import { type GitHubError, GitHubFailed, GitHubNotFound, GitHubRefused } from "./errors.ts";
import { defaultBranchFile, isOurBot } from "./files.ts";
import { Api, type Response, statusError } from "./http/Api.ts";
import { Cursors } from "./http/paging.ts";
import { part, refPath } from "./http/paths.ts";
import { arr, at, bool, type Json, obj, str, u64, WireError } from "./wire/json.ts";
import { ok, writeError } from "./writes/failure.ts";

type Api_ = Api["Service"];

/** A review thread of the PR, as `threadsMarked` finds it. */
export interface ReviewThread {
  /** Its GraphQL id, to resolve it by. */
  readonly id: string;
  readonly resolved: boolean;
  /** Who resolved it, while it is resolved. */
  readonly resolvedBy: Option.Option<string>;
  /** The comment that starts it, to reply to. */
  readonly commentId: number;
  readonly body: string;
  /**
   * The last reply, if any: who wrote it, and what. Its writer is named only where a person
   * wrote it: GitHub names an App's bot here by its bare slug, which a person's login may equal,
   * so a reply that is not a person's has no one's name (`""`).
   */
  readonly reply: Option.Option<{ readonly login: string; readonly body: string }>;
}

/**
 * A page of a PR's review threads, each with its first comment and its last: the Rust's `THREADS`,
 * paged.
 */
export const THREADS = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id isResolved resolvedBy { login }
      first: comments(first: 1) { nodes { databaseId body author { __typename login } } }
      last: comments(last: 1) { nodes { databaseId body author { __typename login } } } } } } }
}`;

/** Where a repo keeps its code owners, in the order GitHub looks. */
export const CODEOWNERS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] as const;

const failed = (what: string, why: string) => new GitHubFailed({ reason: `${what}: ${why}` });

/** The first comment of a thread's `key` connection, read strictly as the Rust's serde does. */
const commentOf = (t: unknown, key: "first" | "last") => {
  const nodes = arr(at(t, key, "nodes"));
  if (nodes === undefined) throw new WireError(`missing field \`${key}\``);
  const c = nodes[0];
  if (c === undefined) return undefined;
  const id = u64(at(c, "databaseId"));
  const body = str(at(c, "body"));
  if (id === undefined || body === undefined) throw new WireError("invalid comment");
  return {
    id,
    body,
    login: str(at(c, "author", "login")),
    type: at(c, "author", "__typename") as Json,
  };
};

/**
 * The PR's review threads that this App's bot started with a comment holding one of `marks`, of
 * every page, 100 a page, `THREAD_PAGES` at most: MergeLoop's own, as its reviews post them. A
 * mark is text anyone can write, so a thread counts only where the App wrote its first comment
 * (`isOurBot`), as the posts read them; the Rust took the mark alone, of the first 100 threads
 * only. A thread whose first comment is gone is none; a last reply is none when it is the first
 * comment itself.
 *
 * Requests: 1 a page, and the bot's login where a marked thread was read.
 */
export const threadsMarked = (
  api: Api_,
  app: App["Service"],
  repo: RepoName,
  number: PrNumber,
  marks: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<ReviewThread>, GitHubError> =>
  Effect.gen(function* () {
    const marked: Array<{ thread: ReviewThread; type: Json; login: Json }> = [];
    const cursors = new Cursors(`review threads of PR #${number}`, THREAD_PAGES);
    for (let after: Json | undefined = null; after !== undefined; ) {
      const data = yield* api.graphqlMissingOk("review threads", THREADS, {
        owner: repo.owner,
        name: repo.name,
        number,
        after,
      });
      const r = at(data, "repository");
      if (obj(r) === undefined)
        return yield* new GitHubNotFound({ what: `repo ${repo.toString()}` });
      if (obj(at(r, "pullRequest")) === undefined)
        return yield* new GitHubNotFound({
          what: `no PR #${number} in ${repo.toString()}`,
          pr: number,
        });
      const page = at(r, "pullRequest", "reviewThreads");
      const nodes = yield* Effect.try({
        try: () => {
          const nodes = arr(at(page, "nodes"));
          if (nodes === undefined) throw new WireError("missing field `reviewThreads`");
          marked.push(
            ...nodes.flatMap((t) => {
              const id = str(at(t, "id"));
              const resolved = bool(at(t, "isResolved"));
              if (id === undefined || resolved === undefined) throw new WireError("invalid thread");
              const first = commentOf(t, "first");
              if (first === undefined || !marks.some((m) => first.body.includes(m))) return [];
              const last = commentOf(t, "last");
              const thread: ReviewThread = {
                id,
                resolved,
                resolvedBy: Option.fromUndefinedOr(str(at(t, "resolvedBy", "login"))),
                commentId: first.id,
                body: first.body,
                reply:
                  last === undefined || last.id === first.id
                    ? Option.none()
                    : Option.some({
                        login: last.type === "User" ? (last.login ?? "") : "",
                        body: last.body,
                      }),
              };
              return [{ thread, type: first.type, login: first.login ?? null }];
            }),
          );
          return nodes;
        },
        catch: (e) => failed("review threads", e instanceof WireError ? e.message : String(e)),
      });
      const next = cursors.next(at(page, "pageInfo"), nodes.length);
      if (next instanceof GitHubFailed) return yield* next;
      after = next;
    }
    const ours = yield* Effect.filter(marked, (m) => isOurBot(app, m.type, m.login, true));
    return ours.map((m) => m.thread);
  });

/** A comment of a review thread: its text, and whether this App's bot wrote it. */
export interface CommentInThread {
  readonly body: string;
  readonly ours: boolean;
}

/** A review thread of the PR with its comments, as the post of a review reads it. */
export interface CommentedThread {
  /** Its GraphQL id, to resolve it or open it again by. */
  readonly id: string;
  readonly resolved: boolean;
  /** The comment that starts it, to reply to. */
  readonly commentId: number;
  /** Its comments, its first first. */
  readonly comments: ReadonlyArray<CommentInThread>;
}

/**
 * A page of a PR's review threads, each with its first comment and its last 99, every one's
 * author: all of a thread of up to 100 comments.
 */
export const THREAD_COMMENTS = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id isResolved
      first: comments(first: 1) { nodes { databaseId body author { __typename login } } }
      rest: comments(last: 99) { nodes { databaseId body author { __typename login } } } } } } }
}`;

/** A thread's comments of its `key` connection, read strictly. */
const commentsOf = (t: unknown, key: "first" | "rest") => {
  const nodes = arr(at(t, key, "nodes"));
  if (nodes === undefined) throw new WireError(`missing field \`${key}\``);
  return nodes.map((c) => {
    const id = u64(at(c, "databaseId"));
    const body = str(at(c, "body"));
    if (id === undefined || body === undefined) throw new WireError("invalid comment");
    return { id, body, type: at(c, "author", "__typename"), login: at(c, "author", "login") };
  });
};

/** The most pages of a PR's review threads read: 5000 threads. */
export const THREAD_PAGES = 50;

/** One page of threads, read strictly: each with its comments, its opener first. */
const threadsOf = (nodes: ReadonlyArray<unknown>) =>
  nodes.flatMap((t) => {
    const id = str(at(t, "id"));
    const resolved = bool(at(t, "isResolved"));
    if (id === undefined || resolved === undefined) throw new WireError("invalid thread");
    const [first] = commentsOf(t, "first");
    if (first === undefined) return [];
    const rest = commentsOf(t, "rest").filter((c) => c.id !== first.id);
    return [{ id, resolved, commentId: first.id, comments: [first, ...rest] }];
  });

/**
 * Every review thread of the PR, 100 a page, each with its comments (the first, and the last 99)
 * and whether this App's bot wrote each, as `isOurBot` reads an author: whoever started the
 * thread. A thread whose first comment is gone is none. The bot's login costs one request, once,
 * where a bot wrote a comment.
 *
 * Differs from the Rust on purpose: it read the first 100 threads only.
 *
 * Requests: 1 a page, and the bot's login.
 */
export const threadComments = (
  api: Api_,
  app: App["Service"],
  repo: RepoName,
  number: PrNumber,
): Effect.Effect<ReadonlyArray<CommentedThread>, GitHubError> =>
  Effect.gen(function* () {
    const threads: Array<ReturnType<typeof threadsOf>[number]> = [];
    const cursors = new Cursors(`review threads of PR #${number}`, THREAD_PAGES);
    for (let after: Json | undefined = null; after !== undefined; ) {
      const data = yield* api.graphqlMissingOk("review threads", THREAD_COMMENTS, {
        owner: repo.owner,
        name: repo.name,
        number,
        after,
      });
      const r = at(data, "repository");
      if (obj(r) === undefined)
        return yield* new GitHubNotFound({ what: `repo ${repo.toString()}` });
      if (obj(at(r, "pullRequest")) === undefined)
        return yield* new GitHubNotFound({
          what: `no PR #${number} in ${repo.toString()}`,
          pr: number,
        });
      const page = at(r, "pullRequest", "reviewThreads");
      const nodes = yield* Effect.try({
        try: () => {
          const nodes = arr(at(page, "nodes"));
          if (nodes === undefined) throw new WireError("missing field `reviewThreads`");
          threads.push(...threadsOf(nodes));
          return nodes;
        },
        catch: (e) => failed("review threads", e instanceof WireError ? e.message : String(e)),
      });
      const next = cursors.next(at(page, "pageInfo"), nodes.length);
      if (next instanceof GitHubFailed) return yield* next;
      after = next;
    }
    return yield* Effect.forEach(threads, (t) =>
      Effect.map(
        Effect.forEach(t.comments, (c) =>
          Effect.map(isOurBot(app, c.type, c.login, true), (ours) => ({ body: c.body, ours })),
        ),
        (comments): CommentedThread => ({ ...t, comments }),
      ),
    );
  });

/** The most pages of a PR's reviews read: 5000 reviews. */
const REVIEW_PAGES = 50;

/** A review someone other than this App's bot left on a PR: who, on which commit, in what state. */
export interface OtherReview {
  readonly login: string;
  readonly commitId: string | undefined;
  /** As GitHub names it: `COMMENTED`, `APPROVED`, `CHANGES_REQUESTED`, `DISMISSED`, `PENDING`. */
  readonly state: string | undefined;
}

/** A PR's reviews as a post reads them: this App's bot's, and everyone else's. */
export interface ReviewsRead {
  /** The bodies of the reviews this App's bot wrote, oldest first. */
  readonly ours: ReadonlyArray<string>;
  /** Each other review, oldest first. */
  readonly others: ReadonlyArray<OtherReview>;
}

/**
 * The PR's reviews, 100 a page: the bodies of those this App's bot wrote, oldest first, and every
 * other one, by whom, on which commit, in what state. The bot's login costs one request, once,
 * where a bot wrote a review.
 *
 * Requests: 1 a page, and the bot's login.
 */
export const ourReviews = (
  api: Api_,
  app: App["Service"],
  repo: RepoName,
  number: PrNumber,
): Effect.Effect<ReviewsRead, GitHubError> =>
  Effect.gen(function* () {
    const bodies: Array<string> = [];
    const others: Array<OtherReview> = [];
    for (let page = 1; ; page++) {
      const path = `/repos/${repo.toString()}/pulls/${number}/reviews?per_page=100&page=${page}`;
      const listed = arr(yield* api.rest("GET", path));
      if (listed === undefined) return yield* failed(`GET ${path}`, "reviews");
      for (const r of listed) {
        const login = at(r, "user", "login");
        if (yield* isOurBot(app, at(r, "user", "type"), login, false))
          bodies.push(str(at(r, "body")) ?? "");
        else if (str(login) !== undefined)
          others.push({
            login: str(login) ?? "",
            commitId: str(at(r, "commit_id")),
            state: str(at(r, "state")),
          });
      }
      if (listed.length < 100) return { ours: bodies, others };
      if (page >= REVIEW_PAGES)
        return yield* failed(`GET ${path}`, `more than ${REVIEW_PAGES} pages`);
    }
  });

/**
 * The first file the PR changes, as GitHub lists them: where a finding about the whole PR goes,
 * as the Rust's `pr.files.first()`. None for a PR that changes none.
 *
 * Requests: 1.
 */
export const firstFile = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
): Effect.Effect<Option.Option<string>, GitHubError> =>
  Effect.gen(function* () {
    const path = `/repos/${repo.toString()}/pulls/${number}/files?per_page=1`;
    const files = arr(yield* api.rest("GET", path));
    if (files === undefined) return yield* failed(`GET ${path}`, "files");
    if (files.length === 0) return Option.none();
    const name = str(at(files[0], "filename"));
    if (name === undefined) return yield* failed(`GET ${path}`, "a file's name");
    return Option.some(name);
  });

/**
 * How many files `head` changes since it left `base`: at most the 300 GitHub's compare lists.
 *
 * Requests: 1.
 */
export const filesChanged = (
  api: Api_,
  repo: RepoName,
  base: string,
  head: string,
): Effect.Effect<number, GitHubError> =>
  Effect.gen(function* () {
    const [b, h] = yield* Effect.all([refPath(base), refPath(head)]);
    const r = yield* api.rest("GET", `/repos/${repo.toString()}/compare/${b}...${h}`);
    const files = arr(at(r, "files"));
    if (files === undefined) return yield* failed("files changed", "missing field `files`");
    return files.length;
  });

/**
 * Whether `login` may push to the repo: GitHub's `write` or `admin`, which `maintain` reads as.
 * Someone who is no collaborator (a 404) may not.
 *
 * Requests: 1.
 */
export const canWrite = (
  api: Api_,
  repo: RepoName,
  login: string,
): Effect.Effect<boolean, GitHubError> =>
  Effect.gen(function* () {
    const who = yield* part(login, "a login");
    const path = `/repos/${repo.toString()}/collaborators/${who}/permission`;
    const res = yield* api.request("GET", path);
    if (res.status === 404) return false;
    if (res.status < 200 || res.status > 299) return yield* statusError(`GET ${path}`, res);
    const permission = str(at(res.body, "permission"));
    return permission === "write" || permission === "admin";
  });

/**
 * The repo's code owners on its default branch, from the first of `CODEOWNERS` that has a file
 * there, empty or not; none when none does. Unlike the Rust, which passed over a path GitHub
 * could not read: any failure is the read's, so a later path's file never stands in for an
 * earlier one GitHub did not say was absent, and the caller decides what a failure means.
 *
 * Requests: 1 to 3.
 */
export const codeOwners = (
  api: Api_,
  repo: RepoName,
): Effect.Effect<Option.Option<CodeOwners.CodeOwners>, GitHubError> =>
  Effect.gen(function* () {
    for (const path of CODEOWNERS) {
      const file = yield* defaultBranchFile(api, repo, path);
      if (Option.isSome(file.text))
        return Option.some(CodeOwners.parse(file.branch, file.text.value));
    }
    return Option.none();
  });

/** The most characters GitHub takes in a comment. */
export const COMMENT_CHARS = 65_536;

const CUT = "\n\n… (cut: too long for GitHub)";

/**
 * `text` then `tail`, as a comment GitHub takes: when too long, `text` loses its end, which says
 * so where there is room to, and `tail` stays whole. Counted as Rust's `char`s, so cut on a whole
 * code point. A `tail` longer than GitHub takes is refused: no caller has one.
 */
export const fitBefore = (text: string, tail: string): string => {
  const room = COMMENT_CHARS - [...tail].length;
  if (room < 0) throw new RangeError(`a comment's tail of ${-room} characters over GitHub's limit`);
  const chars = [...text];
  if (chars.length <= room) return `${text}${tail}`;
  const cut = [...CUT].length;
  if (room < cut) return `${chars.slice(0, room).join("")}${tail}`;
  return `${chars.slice(0, room - cut).join("")}${CUT}${tail}`;
};

/** A comment GitHub takes: one too long loses its end, which says so. Counted as Rust's `char`s. */
export const fitComment = (text: string): string => fitBefore(text, "");

/** A comment that starts a review thread: on `line` of `path`, or on the whole file. */
export interface ThreadComment {
  readonly path: string;
  readonly line: Option.Option<number>;
  readonly body: string;
}

/** What a review says of a PR. */
export type Verdict = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

const charCount = (s: string) => [...s].length;

/**
 * The marks `body` ends in: its closing HTML comments, with the whitespace before them, which a
 * reader finds the body by. Empty where it ends in none.
 */
export const marksOf = (body: string): string => {
  let start = body.length;
  for (;;) {
    const head = body.slice(0, start).trimEnd();
    const open = head.lastIndexOf("<!--");
    // Only where its last `-->` closes its last `<!--`, and ends it.
    if (open < 0 || head.indexOf("-->", open) !== head.length - 3) break;
    start = open;
  }
  return body.slice(body.slice(0, start).trimEnd().length);
};

/**
 * The mark of a review whose comments went into its body, put just before the body's last mark:
 * so the lines that end it, which only MergeLoop writes, say where its comments went.
 */
export const COMMENTS_IN_BODY = "<!-- mergeloop-comments-in-body -->";

/**
 * The review's body with each comment's thread in it, as one that GitHub would not take on its
 * line goes: whole while it fits, else saying where it is; then fitted. The body's marks stay at
 * its end, after the comments, so the review is found by them; `COMMENTS_IN_BODY` goes just
 * before the last of them.
 */
export const withComments = (body: string, comments: ReadonlyArray<ThreadComment>): string => {
  const trimmed = Str.trim(body);
  const found = marksOf(trimmed);
  const last = found.lastIndexOf("<!--");
  // Said once: a body that says so already is kept as it is.
  const marked =
    last < 0 || found.includes(COMMENTS_IN_BODY)
      ? found
      : `${found.slice(0, last)}${COMMENTS_IN_BODY}\n${found.slice(last)}`;
  // Marks longer than GitHub takes are no marks: the body is fitted whole.
  const tail = charCount(marked) <= COMMENT_CHARS ? marked : "";
  let all = tail === "" ? trimmed : trimmed.slice(0, trimmed.length - found.length);
  const room = COMMENT_CHARS - charCount(tail);
  for (const c of comments) {
    const place = Option.match(c.line, { onNone: () => c.path, onSome: (l) => `${c.path}:${l}` });
    const whole = `\n\n**\`${place}\`**\n${c.body}`;
    const short = `\n\n**\`${place}\`**\nToo long to show here with the rest: the PR's review in MergeLoop shows it whole, with its test to download.`;
    const left = Math.max(0, room - charCount(all));
    if (charCount(whole) <= left) all += whole;
    else if (charCount(short) <= left) all += short;
  }
  return fitBefore(all, tail);
};

/** A write's failure: refused (422) as `GitHubRefused`, which a repeat meets again. */
const refusedOr = (what: string, res: Response) =>
  res.status === 422
    ? new GitHubRefused({ reason: `${what}: 422 ${JSON.stringify(res.body)}` })
    : writeError(what, res);

/**
 * Posts a review of `head` with `verdict`: its body, and a thread for each comment. Each try
 * GitHub turns down (422) gives way to the next, as the Rust's: the comments in the body instead
 * (a line outside the diff), then as a comment (a request for changes on a PR the App opened),
 * then both. Any other answer fails it, as does the last try turned down (`GitHubRefused`). Where
 * it went: its comments as threads on their lines (`"lines"`, as with none), or in its body.
 *
 * Requests: 1 to 4.
 */
export const reviewLines = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  head: string,
  verdict: Verdict,
  body: string,
  comments: ReadonlyArray<ThreadComment>,
): Effect.Effect<"lines" | "body", GitHubError> =>
  Effect.gen(function* () {
    const path = `/repos/${repo.toString()}/pulls/${number}/reviews`;
    const lines: Array<Json> = comments.map((c) =>
      Option.match(c.line, {
        onNone: () => ({ path: c.path, subject_type: "file", body: c.body }),
        onSome: (line) => ({ path: c.path, line, side: "RIGHT", body: c.body }),
      }),
    );
    const all = withComments(body, comments);
    const tries: Array<readonly [Verdict, Array<Json>, string]> = [[verdict, lines, body]];
    if (comments.length > 0) tries.push([verdict, [], all]);
    if (verdict !== "COMMENT") {
      tries.push(["COMMENT", lines, body]);
      if (comments.length > 0) tries.push(["COMMENT", [], all]);
    }
    let last: GitHubError | undefined;
    for (const [event, these, text] of tries) {
      const res = yield* api.request(
        "POST",
        path,
        { commit_id: head, event, body: text, comments: these },
        { retries: false },
      );
      if (ok(res)) return these.length > 0 || comments.length === 0 ? "lines" : "body";
      last = refusedOr(`POST ${path}`, res);
      if (res.status !== 422) return yield* last;
    }
    return yield* last ?? failed(`POST ${path}`, "nothing to post");
  });

/**
 * Replies in the thread review comment `commentId` starts, fitted.
 *
 * Requests: 1.
 */
export const replyInThread = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  commentId: number,
  body: string,
): Effect.Effect<void, GitHubError> =>
  Effect.flatMap(
    api.request(
      "POST",
      `/repos/${repo.toString()}/pulls/${number}/comments/${commentId}/replies`,
      { body: fitComment(body) },
      { retries: false },
    ),
    (res) => (ok(res) ? Effect.void : Effect.fail(refusedOr(`reply in #${number}`, res))),
  );

const RESOLVE =
  "mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }";
const UNRESOLVE =
  "mutation($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { thread { id } } }";

/**
 * Resolves review thread `id`, or opens it again.
 *
 * Requests: 1.
 */
export const resolveThread = (
  api: Api_,
  id: string,
  resolved: boolean,
): Effect.Effect<void, GitHubError> =>
  Effect.asVoid(api.graphql("resolve thread", resolved ? RESOLVE : UNRESOLVE, { id }));

/**
 * Asks these users, and teams as `org/team`, to review the PR. GitHub skips the PR's author.
 * Nothing to ask asks nothing. One GitHub refuses (422), as a login that may not review, fails
 * it as `GitHubRefused`.
 *
 * Requests: 0 or 1.
 */
export const requestReviewers = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  asked: ReadonlyArray<string>,
): Effect.Effect<void, GitHubError> =>
  asked.length === 0
    ? Effect.void
    : Effect.flatMap(
        api.request(
          "POST",
          `/repos/${repo.toString()}/pulls/${number}/requested_reviewers`,
          {
            reviewers: asked.filter((a) => !a.includes("/")),
            team_reviewers: asked.flatMap((a) => {
              const at = a.indexOf("/");
              return at < 0 ? [] : [a.slice(at + 1)];
            }),
          },
          // It sets who is asked: asking again asks no one twice.
          { retries: true },
        ),
        (res) =>
          ok(res)
            ? Effect.void
            : Effect.fail(
                res.status === 422
                  ? refusedOr(`request reviewers on #${number}`, res)
                  : statusError(`request reviewers on #${number}`, res),
              ),
      );

/**
 * Comments on the PR as the App.
 *
 * Requests: 1.
 */
export const comment = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  body: string,
): Effect.Effect<void, GitHubError> =>
  Effect.flatMap(
    api.request(
      "POST",
      `/repos/${repo.toString()}/issues/${number}/comments`,
      { body },
      {
        retries: false,
      },
    ),
    (res) => (ok(res) ? Effect.void : Effect.fail(writeError(`comment on #${number}`, res))),
  );

export class Reviewing extends Context.Service<
  Reviewing,
  {
    readonly threadsMarked: (
      repo: RepoName,
      number: PrNumber,
      marks: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<ReviewThread>, GitHubError>;
    readonly filesChanged: (
      repo: RepoName,
      base: string,
      head: string,
    ) => Effect.Effect<number, GitHubError>;
    readonly canWrite: (repo: RepoName, login: string) => Effect.Effect<boolean, GitHubError>;
    readonly codeOwners: (
      repo: RepoName,
    ) => Effect.Effect<Option.Option<CodeOwners.CodeOwners>, GitHubError>;
    readonly reviewLines: (
      repo: RepoName,
      number: PrNumber,
      head: string,
      verdict: Verdict,
      body: string,
      comments: ReadonlyArray<ThreadComment>,
    ) => Effect.Effect<"lines" | "body", GitHubError>;
    readonly replyInThread: (
      repo: RepoName,
      number: PrNumber,
      commentId: number,
      body: string,
    ) => Effect.Effect<void, GitHubError>;
    readonly resolveThread: (id: string, resolved: boolean) => Effect.Effect<void, GitHubError>;
    readonly requestReviewers: (
      repo: RepoName,
      number: PrNumber,
      asked: ReadonlyArray<string>,
    ) => Effect.Effect<void, GitHubError>;
    readonly comment: (
      repo: RepoName,
      number: PrNumber,
      body: string,
    ) => Effect.Effect<void, GitHubError>;
    readonly threadComments: (
      repo: RepoName,
      number: PrNumber,
    ) => Effect.Effect<ReadonlyArray<CommentedThread>, GitHubError>;
    readonly ourReviews: (
      repo: RepoName,
      number: PrNumber,
    ) => Effect.Effect<ReviewsRead, GitHubError>;
    readonly firstFile: (
      repo: RepoName,
      number: PrNumber,
    ) => Effect.Effect<Option.Option<string>, GitHubError>;
  }
>()("@mergeloop/github/Reviewing") {
  /** As the installation `Tokens` acts for, its App telling its bot's login. */
  static readonly layer = Layer.effect(
    Reviewing,
    Effect.gen(function* () {
      const api = yield* Api;
      const app = yield* App;
      return Reviewing.of({
        threadsMarked: (repo, number, marks) => threadsMarked(api, app, repo, number, marks),
        filesChanged: (repo, base, head) => filesChanged(api, repo, base, head),
        canWrite: (repo, login) => canWrite(api, repo, login),
        codeOwners: (repo) => codeOwners(api, repo),
        reviewLines: (repo, number, head, verdict, body, comments) =>
          reviewLines(api, repo, number, head, verdict, body, comments),
        replyInThread: (repo, number, commentId, body) =>
          replyInThread(api, repo, number, commentId, body),
        resolveThread: (id, resolved) => resolveThread(api, id, resolved),
        requestReviewers: (repo, number, asked) => requestReviewers(api, repo, number, asked),
        comment: (repo, number, body) => comment(api, repo, number, body),
        threadComments: (repo, number) => threadComments(api, app, repo, number),
        ourReviews: (repo, number) => ourReviews(api, app, repo, number),
        firstFile: (repo, number) => firstFile(api, repo, number),
      });
    }),
  ).pipe(Layer.provide(Api.layer));
}
