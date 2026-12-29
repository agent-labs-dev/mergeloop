// The reads of a repository, its PRs and its branches: `crates/github/src/repo.rs` and
// `files.rs`. Each takes the `Api` it reads through.
import { type PrNumber, RepoConfig, type RepoName, Trailers } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as CodeOwners from "../codeOwners.ts";
import { type GitHubError, GitHubFailed, GitHubNotFound } from "../errors.ts";
import type { Commit } from "../GitHub.ts";
import * as Q from "../graphql/queries.ts";
import type { Api } from "../http/Api.ts";
import { Cursors } from "../http/paging.ts";
import { refPath } from "../http/paths.ts";
import type {
  LabelHistory,
  MergeState,
  PullRequest,
  RepoSnapshot,
  SnapshotParts,
} from "../pullRequest.ts";
import { commitsOf, diffIdOf } from "../wire/compare.ts";
import { arr, at, bool, isNull, type Json, obj, str, u64, WireError } from "../wire/json.ts";
import {
  fromNode,
  fromParts,
  hasBotLabelEvent,
  readLabelHistory,
} from "../wire/pullRequestNode.ts";

type Api_ = Api["Service"];

/** A parse of GitHub's answer: a field it lacks fails the call, as serde's error does. */
export const parsing = <A>(what: string, parse: () => A): Effect.Effect<A, GitHubFailed> =>
  Effect.try({
    try: parse,
    catch: (e) =>
      new GitHubFailed({ reason: `${what}: ${e instanceof WireError ? e.message : String(e)}` }),
  });

/** A required field: missing fails the call with `context`, as the Rust's `.context(...)`. */
const required = <A>(value: A | undefined, context: string): Effect.Effect<A, GitHubFailed> =>
  value === undefined ? Effect.fail(new GitHubFailed({ reason: context })) : Effect.succeed(value);

const vars = (repo: RepoName, more: { readonly [k: string]: Json } = {}): Json => ({
  owner: repo.owner,
  name: repo.name,
  ...more,
});

/**
 * The labeled PRs a snapshot reads at a time, every tick: a page of 25, each PR with its last 20
 * label events, asks 203 connections, 2 points.
 */
const SNAPSHOT_PAGE = 25;

/** The repo's config file on its default branch, at the first config path that has one. */
export const configFile = (
  api: Api_,
  repo: RepoName,
): Effect.Effect<RepoConfig.ConfigText, GitHubError> =>
  Effect.gen(function* () {
    const data = yield* api.graphqlMissingOk("config file", Q.CONFIG_FILE, vars(repo));
    // A missing repo is a `NOT_FOUND` the query lets through: it is not found.
    if (isNull(at(data, "repository"))) {
      return yield* new GitHubNotFound({ what: `repo ${repo.toString()}` });
    }
    const r = at(data, "repository", "defaultBranchRef");
    const texts = RepoConfig.CONFIG_PATH_ALL.map((_, i) =>
      str(at(r, "target", `c${i}`, "object", "text")),
    );
    const found = Math.max(
      0,
      texts.findIndex((t) => t !== undefined),
    );
    yield* required(str(at(r, "name")), "the repo has no default branch");
    yield* required(str(at(r, "target", "oid")), "trunk sha");
    return {
      at: RepoConfig.CONFIG_PATH_ALL[found] ?? "current",
      text: Option.fromUndefinedOr(texts[found]),
    };
  });

/** The most pages of one label's PRs a snapshot reads: 2500 PRs. */
const SNAPSHOT_PAGES = 100;

/** One page of a snapshot query: the repository without its PRs, its PR nodes, the next cursor. */
const snapshotPage = (
  api: Api_,
  repo: RepoName,
  labels: RepoConfig.Labels,
  query: string,
  after: Json,
  cursors: Cursors,
) =>
  Effect.gen(function* () {
    const data = yield* api.graphql(
      "snapshot",
      query,
      vars(repo, {
        label: labels.trigger,
        priority: labels.priority,
        failed: labels.failed,
        page: SNAPSHOT_PAGE,
        after,
      }),
    );
    const repository = obj(at(data, "repository"));
    if (repository === undefined || !Object.hasOwn(repository, "pullRequests")) {
      return yield* new GitHubFailed({ reason: "repository.pullRequests" });
    }
    const { pullRequests: page, ...rest } = repository;
    const prs = arr(at(page, "nodes")) ?? [];
    // Differs on purpose: the Rust ends the list at a next page without a cursor.
    const next = cursors.next(at(page, "pageInfo"), prs.length);
    if (next instanceof GitHubFailed) return yield* next;
    return [rest as Json, prs, next] as const;
  });

/**
 * The repository and its PR nodes: every page of the trigger label's PRs, then every page of the
 * failed label's, by number, each once.
 */
export const snapshotParts = (
  api: Api_,
  repo: RepoName,
  labels: RepoConfig.Labels,
): Effect.Effect<SnapshotParts, GitHubError> =>
  Effect.gen(function* () {
    const prs: Array<Json> = [];
    let repository: Json = null;
    for (const [i, query] of [Q.SNAPSHOT, Q.SNAPSHOT_FAILED].entries()) {
      const cursors = new Cursors(`snapshot of ${repo.toString()}`, SNAPSHOT_PAGES);
      for (let after: Json | undefined = null; after !== undefined; ) {
        const read: readonly [Json, ReadonlyArray<Json>, string | undefined] = yield* snapshotPage(
          api,
          repo,
          labels,
          query,
          after,
          cursors,
        );
        const [rest, page, next] = read;
        // The rest of the repo is the same on every page: the first page's.
        if (i === 0 && after === null) repository = rest;
        prs.push(...page);
        after = next;
      }
    }
    // `sort_by_key` and `dedup_by_key` on `as_u64`: none first, stable, adjacent repeats dropped.
    const key = (pr: Json) => u64(at(pr, "number"));
    prs.sort((a, b) => {
      const x = key(a);
      const y = key(b);
      return x === y ? 0 : x === undefined ? -1 : y === undefined ? 1 : x - y;
    });
    const deduped = prs.filter((pr, i) => i === 0 || key(prs[i - 1] as Json) !== key(pr));
    return { repository, prs: deduped };
  });

/** This App's login, read only for an answer with a label event a bot made. */
type Bot = Effect.Effect<string, GitHubError>;

const botFor = (nodes: ReadonlyArray<Json>, bot: Bot | undefined) =>
  bot !== undefined && nodes.some(hasBotLabelEvent)
    ? Effect.map(bot, (b): string | undefined => b)
    : Effect.succeed(undefined);

/** The repo and its queued PRs, the label events of `bot` (this App's login) marked the App's. */
export const snapshot = (
  api: Api_,
  repo: RepoName,
  labels: RepoConfig.Labels,
  bot?: Bot,
): Effect.Effect<RepoSnapshot, GitHubError> =>
  Effect.gen(function* () {
    const parts = yield* snapshotParts(api, repo, labels);
    const prs = parts.prs as ReadonlyArray<Json>;
    const login = yield* botFor(prs, bot);
    return yield* parsing("snapshot", () =>
      fromParts(parts.repository as Json, prs, labels, login),
    );
  });

/** A PR's node, whatever its state and labels. A PR GitHub does not have is not found. */
export const pullRequestNode = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
): Effect.Effect<Json, GitHubError> =>
  Effect.gen(function* () {
    const r = yield* prAnswer(api, "pull request node", Q.PULL_REQUEST_NODE, repo, number);
    return at(r, "pullRequest");
  });

/**
 * A PR, queued or not, its code owners checked against the trunk's, the label events of `bot`
 * (this App's login) marked the App's.
 */
export const pullRequest = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  bot?: Bot,
): Effect.Effect<PullRequest, GitHubError> =>
  Effect.gen(function* () {
    const r = yield* prAnswer(api, "pull request", Q.PULL_REQUEST, repo, number);
    const login = yield* botFor([at(r, "pullRequest")], bot);
    return yield* parsing("pull request", () => fromNode(at(r, "pullRequest"), r, login));
  });

/**
 * The `repository` of GitHub's answer to `query` about PR `number`, every read of one PR's node
 * asks through here. GitHub answers a PR or a repo it does not have with `NOT_FOUND` errors beside
 * the data, which is let through (`graphqlMissingOk`) to say which: not found as the repo when the
 * answer has no repository (missing, renamed, or not the installation's), and as the PR, naming
 * it, only when the repository answered with no such PR. Any other error fails the read.
 */
const prAnswer = (
  api: Api_,
  name: string,
  query: string,
  repo: RepoName,
  number: PrNumber,
  more: { readonly [k: string]: Json } = {},
) =>
  Effect.gen(function* () {
    const data = yield* api.graphqlMissingOk(name, query, vars(repo, { number, ...more }));
    const r = at(data, "repository");
    if (obj(r) === undefined) {
      return yield* new GitHubNotFound({ what: `repo ${repo.toString()}` });
    }
    if (obj(at(r, "pullRequest")) === undefined) {
      return yield* new GitHubNotFound({
        what: `no PR #${number} in ${repo.toString()}`,
        pr: number,
      });
    }
    return r;
  });

/**
 * PR `number`'s last `last` label events (at most `LABEL_HISTORY_MOST`), and their count, those
 * of `bot` (this App's login) marked the App's.
 */
export const labelHistory = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  last: number,
  bot?: Bot,
): Effect.Effect<LabelHistory, GitHubError> =>
  Effect.gen(function* () {
    const n = Math.max(1, Math.min(Math.floor(last), Q.LABEL_HISTORY_MOST));
    const r = yield* prAnswer(api, "label history", Q.LABEL_HISTORY, repo, number, { last: n });
    const login = yield* botFor([at(r, "pullRequest")], bot);
    return yield* parsing("label history", () => readLabelHistory(at(r, "pullRequest"), login));
  });

/** How many of the PR's first 100 review threads are unresolved, as GitHub has them now. */
export const unresolvedThreads = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
): Effect.Effect<number, GitHubError> =>
  Effect.gen(function* () {
    const r = yield* prAnswer(api, "unresolved threads", Q.UNRESOLVED_THREADS, repo, number);
    const pr = at(r, "pullRequest");
    return yield* parsing("unresolved threads", () => {
      const nodes = arr(at(pr, "reviewThreads", "nodes"));
      if (nodes === undefined) throw new WireError("missing field `reviewThreads`");
      return nodes.filter((t) => {
        const resolved = bool(at(t, "isResolved"));
        if (resolved === undefined) throw new WireError("invalid type at `isResolved`");
        return !resolved;
      }).length;
    });
  });

/** The open PRs of a stack, bottom to top. */
export const stackLayers = (
  api: Api_,
  repo: RepoName,
  stack: PrNumber,
): Effect.Effect<ReadonlyArray<PrNumber>, GitHubError> =>
  Effect.gen(function* () {
    const r = yield* api.rest("GET", `/repos/${repo.toString()}/stacks/${stack}`);
    const prs = yield* required(arr(at(r, "pull_requests")), "stack pull_requests");
    return prs
      .filter((p) => at(p, "state") === "open")
      .flatMap((p) => {
        const n = u64(at(p, "number"));
        return n === undefined ? [] : [n];
      });
  });

/**
 * The commit a ref points at. GitHub answers a ref that does not exist, but prefixes others, with
 * 200 and an array of those: that is not found, as a 404 is.
 */
const refSha = (api: Api_, repo: RepoName, ref: string): Effect.Effect<string, GitHubError> =>
  Effect.gen(function* () {
    const r = yield* api.rest("GET", `/repos/${repo.toString()}/git/ref/${yield* refPath(ref)}`);
    if (Array.isArray(r)) return yield* new GitHubNotFound({ what: `ref ${ref}` });
    return yield* required(str(at(r, "object", "sha")), "ref sha");
  });

export const branchSha = (api: Api_, repo: RepoName, branch: string) =>
  refSha(api, repo, `heads/${branch}`);

/** A PR's head, from its `refs/pull/<n>/head`: where a fork PR's head shows in the base repo. */
export const pullHead = (api: Api_, repo: RepoName, number: PrNumber) =>
  refSha(api, repo, `pull/${number}/head`);

const compare = (api: Api_, repo: RepoName, base: string, head: string) =>
  Effect.flatMap(Effect.all([refPath(base), refPath(head)]), ([b, h]) =>
    api.rest("GET", `/repos/${repo.toString()}/compare/${b}...${h}`),
  );

/** Whether `head` lacks commits of `base`: it needs a rebase onto it. */
export const behind = (api: Api_, repo: RepoName, base: string, head: string) =>
  Effect.flatMap(compare(api, repo, base, head), (r) =>
    Effect.map(required(u64(at(r, "behind_by")), "behind_by"), (n) => n > 0),
  );

/** What `head` changes since it left `base`, as an id a restack keeps. */
export const diffId = (
  api: Api_,
  repo: RepoName,
  base: string,
  head: string,
): Effect.Effect<Option.Option<string>, GitHubError> =>
  Effect.flatMap(compare(api, repo, base, head), (r) =>
    Effect.map(
      Effect.promise(() => diffIdOf(r)),
      Option.fromUndefinedOr,
    ),
  );

/** The commits `head` has since it left `base`, oldest first, when they are one line. */
export const commits = (
  api: Api_,
  repo: RepoName,
  base: string,
  head: string,
): Effect.Effect<Option.Option<ReadonlyArray<string>>, GitHubError> =>
  Effect.map(compare(api, repo, base, head), (r) => Option.fromUndefinedOr(commitsOf(r)));

/** Whether workflow runs on `sha` wait for a maintainer to approve them. */
export const awaitingApproval = (api: Api_, repo: RepoName, sha: string) =>
  Effect.map(
    api.rest(
      "GET",
      `/repos/${repo.toString()}/actions/runs?head_sha=${sha}&status=action_required&per_page=1`,
    ),
    (r) => u64(at(r, "total_count")),
  ).pipe(
    Effect.flatMap((total) =>
      total === undefined
        ? Effect.fail(new GitHubFailed({ reason: "action_required runs: no `total_count`" }))
        : Effect.succeed(total > 0),
    ),
  );

/**
 * Whether PR `number` changes a file that one of `patterns` matches, as CODEOWNERS reads a
 * pattern. A renamed file counts under both its names. `ifCut` answers for a PR whose files fill
 * all GitHub lists, 3000 at 100 a page, with none listed matching.
 */
export const changesMatching = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  patterns: ReadonlyArray<string>,
  ifCut: boolean,
): Effect.Effect<boolean, GitHubError> =>
  Effect.gen(function* () {
    for (let page = 1; page <= 30; page++) {
      const r = yield* api.rest(
        "GET",
        `/repos/${repo.toString()}/pulls/${number}/files?per_page=100&page=${page}`,
      );
      const files = yield* required(arr(r), "PR files");
      const matching = (f: Json) =>
        [at(f, "filename"), at(f, "previous_filename")].some((n) => {
          const path = str(n);
          return path !== undefined && patterns.some((p) => CodeOwners.matches(p, path));
        });
      if (files.some(matching)) return true;
      if (files.length < 100) return false;
    }
    return ifCut;
  });

/** The most pages of a PR's commits read: 10000 commits, past what GitHub lists of a PR. */
const COMMIT_PAGES = 100;

/**
 * The messages of every commit on PR `number`, oldest first, 100 a page.
 *
 * Differs on purpose: a next page without a cursor, or with one seen before, fails the call; the
 * Rust asks for the first page again, and again.
 */
export const commitMessages = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
): Effect.Effect<ReadonlyArray<string>, GitHubError> =>
  Effect.gen(function* () {
    const messages: Array<string> = [];
    const cursors = new Cursors(`commits of PR #${number}`, COMMIT_PAGES);
    for (let after: Json | undefined = null; after !== undefined; ) {
      const r = yield* prAnswer(api, "commit_messages", Q.COMMIT_MESSAGES, repo, number, {
        after,
      });
      const c = at(r, "pullRequest", "commits");
      const nodes = yield* required(arr(at(c, "nodes")), "the PR's commits");
      for (const n of nodes) {
        const m = str(at(n, "commit", "message"));
        if (m !== undefined) messages.push(m);
      }
      const next = cursors.next(at(c, "pageInfo"), nodes.length);
      if (next instanceof GitHubFailed) return yield* next;
      after = next;
    }
    return messages;
  });

/** How many of its fix budget the PR has used, from its commits, newest first. */
export const fixesUsed = (api: Api_, repo: RepoName, number: PrNumber) =>
  Effect.map(commitMessages(api, repo, number), (m) => Trailers.fixesUsed([...m].reverse()));

/** The PR's description as GitHub has it now. */
export const prBody = (api: Api_, repo: RepoName, number: PrNumber) =>
  Effect.map(
    api.rest("GET", `/repos/${repo.toString()}/pulls/${number}`),
    (r) => str(at(r, "body")) ?? "",
  );

/** The merge commit of the PR, if it merged at `head`. */
export const mergedAs = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  head: string,
): Effect.Effect<Option.Option<string>, GitHubError> =>
  Effect.map(api.rest("GET", `/repos/${repo.toString()}/pulls/${number}`), (pr) =>
    at(pr, "merged") === true && at(pr, "head", "sha") === head
      ? Option.fromUndefinedOr(str(at(pr, "merge_commit_sha")))
      : Option.none(),
  );

/** Whether the PR merged, as REST's pull says it, and the head it shows: never asked of a head. */
export const mergeState = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
): Effect.Effect<MergeState, GitHubError> =>
  Effect.flatMap(api.rest("GET", `/repos/${repo.toString()}/pulls/${number}`), (pr) =>
    Effect.all({
      merged: required(bool(at(pr, "merged")), "pull merged"),
      head: required(str(at(pr, "head", "sha")), "pull head"),
    }),
  );

/** The tree of commit `sha`. */
export const commitTree = (api: Api_, repo: RepoName, sha: string) =>
  Effect.flatMap(api.rest("GET", `/repos/${repo.toString()}/git/commits/${sha}`), (r) =>
    required(str(at(r, "tree", "sha")), "commit tree"),
  );

/** Commit `sha` as Git has it: its tree, its parents in order, and its message. */
export const commit = (api: Api_, repo: RepoName, sha: string) =>
  Effect.flatMap(api.rest("GET", `/repos/${repo.toString()}/git/commits/${sha}`), (r) =>
    Effect.gen(function* () {
      const tree = yield* required(str(at(r, "tree", "sha")), "commit tree");
      const listed = yield* required(arr(at(r, "parents")), "commit parents");
      const parents: Array<string> = [];
      for (const p of listed) parents.push(yield* required(str(at(p, "sha")), "commit parent"));
      const message = yield* required(str(at(r, "message")), "commit message");
      return { tree, parents, message } satisfies Commit;
    }),
  );
