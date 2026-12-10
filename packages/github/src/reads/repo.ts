// The reads of a repository, its PRs and its branches: `crates/github/src/repo.rs` and
// `files.rs`. Each takes the `Api` it reads through.
import { type PrNumber, RepoConfig, type RepoName, Trailers } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type GitHubError, GitHubFailed, GitHubNotFound } from "../errors.ts";
import * as Q from "../graphql/queries.ts";
import type { Api } from "../http/Api.ts";
import type { PullRequest, RepoSnapshot, SnapshotParts } from "../pullRequest.ts";
import { commitsOf, diffIdOf } from "../wire/compare.ts";
import { arr, at, bool, isNull, type Json, obj, str, u64, WireError } from "../wire/json.ts";
import { fromNode, fromParts } from "../wire/pullRequestNode.ts";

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

/** The labeled PRs a snapshot reads at a time: a page of 25 costs 1 point, of 100 5, every tick. */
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

/** One page of a snapshot query: the repository without its PRs, its PR nodes, the next cursor. */
const snapshotPage = (
  api: Api_,
  repo: RepoName,
  labels: RepoConfig.Labels,
  query: string,
  after: Json,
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
    const more =
      at(page, "pageInfo", "hasNextPage") === true && !isNull(at(page, "pageInfo", "endCursor"));
    return [rest as Json, prs, more ? at(page, "pageInfo", "endCursor") : undefined] as const;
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
    // The rest of the repo is the same on every page: the first page's.
    const [repository, first, firstAfter] = yield* snapshotPage(
      api,
      repo,
      labels,
      Q.SNAPSHOT,
      null,
    );
    const prs: Array<Json> = [...first];
    for (let after = firstAfter; after !== undefined; ) {
      const [, page, next] = yield* snapshotPage(api, repo, labels, Q.SNAPSHOT, after);
      prs.push(...page);
      after = next;
    }
    const [, failed, failedAfter] = yield* snapshotPage(api, repo, labels, Q.SNAPSHOT_FAILED, null);
    prs.push(...failed);
    for (let after = failedAfter; after !== undefined; ) {
      const [, page, next] = yield* snapshotPage(api, repo, labels, Q.SNAPSHOT_FAILED, after);
      prs.push(...page);
      after = next;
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

export const snapshot = (
  api: Api_,
  repo: RepoName,
  labels: RepoConfig.Labels,
): Effect.Effect<RepoSnapshot, GitHubError> =>
  Effect.flatMap(snapshotParts(api, repo, labels), (parts) =>
    parsing("snapshot", () =>
      fromParts(parts.repository as Json, parts.prs as ReadonlyArray<Json>, labels),
    ),
  );

/** A PR's node, whatever its state and labels. A PR GitHub does not have is not found. */
export const pullRequestNode = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
): Effect.Effect<Json, GitHubError> =>
  Effect.gen(function* () {
    const data = yield* api.graphql(
      "pull request node",
      Q.PULL_REQUEST_NODE,
      vars(repo, { number }),
    );
    const pr = at(data, "repository", "pullRequest");
    if (obj(pr) === undefined) {
      return yield* new GitHubNotFound({ what: `no PR #${number} in ${repo.toString()}` });
    }
    return pr;
  });

/** A PR, queued or not, its code owners checked against the trunk's. */
export const pullRequest = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
): Effect.Effect<PullRequest, GitHubError> =>
  Effect.gen(function* () {
    const data = yield* api.graphql("pull request", Q.PULL_REQUEST, vars(repo, { number }));
    const r = at(data, "repository");
    if (obj(at(r, "pullRequest")) === undefined) {
      return yield* new GitHubNotFound({ what: `no PR #${number} in ${repo.toString()}` });
    }
    return yield* parsing("pull request", () => fromNode(at(r, "pullRequest"), r));
  });

/** How many of the PR's first 100 review threads are unresolved, as GitHub has them now. */
export const unresolvedThreads = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
): Effect.Effect<number, GitHubError> =>
  Effect.gen(function* () {
    const data = yield* api.graphql(
      "unresolved threads",
      Q.UNRESOLVED_THREADS,
      vars(repo, { number }),
    );
    const pr = at(data, "repository", "pullRequest");
    if (obj(pr) === undefined) {
      return yield* new GitHubNotFound({ what: `no PR #${number} in ${repo.toString()}` });
    }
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
    const r = yield* api.rest("GET", `/repos/${repo.toString()}/git/ref/${ref}`);
    if (Array.isArray(r)) return yield* new GitHubNotFound({ what: `ref ${ref}` });
    return yield* required(str(at(r, "object", "sha")), "ref sha");
  });

export const branchSha = (api: Api_, repo: RepoName, branch: string) =>
  refSha(api, repo, `heads/${branch}`);

/** A PR's head, from its `refs/pull/<n>/head`: where a fork PR's head shows in the base repo. */
export const pullHead = (api: Api_, repo: RepoName, number: PrNumber) =>
  refSha(api, repo, `pull/${number}/head`);

const compare = (api: Api_, repo: RepoName, base: string, head: string) =>
  api.rest("GET", `/repos/${repo.toString()}/compare/${base}...${head}`);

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
    (r) => (u64(at(r, "total_count")) ?? 0) > 0,
  );

/** Whether PR `number` changes a file under `dir`. GitHub lists at most 3000, 100 a page. */
export const changesUnder = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  dir: string,
): Effect.Effect<boolean, GitHubError> =>
  Effect.gen(function* () {
    for (let page = 1; page <= 30; page++) {
      const r = yield* api.rest(
        "GET",
        `/repos/${repo.toString()}/pulls/${number}/files?per_page=100&page=${page}`,
      );
      const files = yield* required(arr(r), "PR files");
      const under = (f: Json) =>
        [at(f, "filename"), at(f, "previous_filename")].some(
          (n) => str(n)?.startsWith(dir) ?? false,
        );
      if (files.some(under)) return true;
      if (files.length < 100) break;
    }
    return false;
  });

/**
 * The messages of every commit on PR `number`, oldest first, 100 a page.
 *
 * Differs on purpose: a page that says there is a next but gives no cursor ends the list; the
 * Rust asks for the first page again, and again.
 */
export const commitMessages = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
): Effect.Effect<ReadonlyArray<string>, GitHubError> =>
  Effect.gen(function* () {
    const messages: Array<string> = [];
    let after: Json = null;
    for (;;) {
      const data = yield* api.graphql(
        "commit_messages",
        Q.COMMIT_MESSAGES,
        vars(repo, { number, after }),
      );
      if (obj(at(data, "repository", "pullRequest")) === undefined) {
        return yield* new GitHubNotFound({ what: `no PR #${number} in ${repo.toString()}` });
      }
      const c = at(data, "repository", "pullRequest", "commits");
      const nodes = yield* required(arr(at(c, "nodes")), "the PR's commits");
      for (const n of nodes) {
        const m = str(at(n, "commit", "message"));
        if (m !== undefined) messages.push(m);
      }
      after = at(c, "pageInfo", "endCursor");
      if (bool(at(c, "pageInfo", "hasNextPage")) !== true || isNull(after)) return messages;
    }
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

/** The tree of commit `sha`. */
export const commitTree = (api: Api_, repo: RepoName, sha: string) =>
  Effect.flatMap(api.rest("GET", `/repos/${repo.toString()}/git/commits/${sha}`), (r) =>
    required(str(at(r, "tree", "sha")), "commit tree"),
  );
