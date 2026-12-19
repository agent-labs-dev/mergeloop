// Files on a repo's default branch, and a change to them proposed as a PR: `files.rs` of
// `crates/github/src`, with `create_blob`, `create_tree`, `create_commit` and `update_branches`
// of `repo.rs`. As the App's installation: the dashboard's config and skill routes read and write
// through it.
//
// A proposal writes only what is MergeLoop's, and only as it read it. The branch it pushes is a
// fixed name, as `mergeloop/config`; a person may have a branch of that name, or open a PR from
// it. So before anything is written:
// - every open PR from the branch, in the repo, whatever its base, must be by this App's bot
//   (`user.type` `Bot`, its login this App's `<slug>[bot]`, ignoring ASCII case);
// - the branch, if it is there, must be at a head GitHub vouches is the bot's (signed by GitHub
//   and verified, committed by `web-flow`, authored by the bot) and that MergeLoop recorded, in
//   the caller's `Ledger`, as made for this very branch of this very repo. GitHub's three fields
//   alone prove a commit was the bot's, not that MergeLoop made it for this branch: a person's
//   squash-merge of a MergeLoop PR has all three, and so has MergeLoop's own commit of another
//   branch pushed onto this one.
// Anything else fails `NotMergeLoops`, with nothing written: no blob, no tree, no commit.
// `ownership` is that one decision; a caller writing to a PR from the branch, or its labels,
// goes through it too.
//
// The push carries what the read saw: a branch read as absent is created, never updated, and a
// branch made meanwhile stops it; a branch read at a head is moved from exactly that head by
// GraphQL's `updateRefs` with `beforeOid`, the Rust's `update_branches`, and a branch moved
// meanwhile stops it. Nothing is force-pushed blind. GitHub refusing the push itself, as a ruleset
// does, is `PushRefused`; GitHub failing (a 5xx, a timeout) is a failure, never a refusal. The
// commit is recorded before it is pushed. After the push, and after the PR's write, the branch is
// read again: the PR is written only while the branch is at the commit this proposal pushed, and
// a PR GitHub answers closed or retargeted stops it. Nothing written is text read from GitHub:
// the commit's message is the PR's title, as the Rust's.
//
// Differs on purpose from the Rust, whose `propose_file` force-pushes the branch whoever made it,
// and edits the first open PR from it whoever opened it: the reads above, and those after the
// push, come first; `objectsAt` reads each open PR's author, base and head.
//
// Requests, each said at its call, before the transport's retries and a token's mint.
import { type RepoConfig as RC, RepoConfig, type RepoName, Str } from "@mergeloop/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { Base64 } from "effect/encoding";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { App } from "./auth/Tokens.ts";
import { type GitHubError, GitHubFailed, GitHubNotFound } from "./errors.ts";
import * as Q from "./graphql/queries.ts";
import { Api, graphqlBody, type Response, statusError } from "./http/Api.ts";
import { part } from "./http/paths.ts";
import { arr, at, isNull, type Json, obj, str, u64 } from "./wire/json.ts";
import { ok, writeError } from "./writes/failure.ts";

type Api_ = Api["Service"];
type App_ = App["Service"];

/** A file at the head of a repo's default branch. */
export interface BranchFile {
  readonly branch: string;
  readonly sha: string;
  /** `None` when the branch has no such file. */
  readonly text: Option.Option<string>;
}

/** A repo's config file on its default branch, where `ConfigPath` finds it, or would put one. */
export interface ConfigFile {
  readonly at: RC.ConfigPath;
  readonly file: BranchFile;
}

/** A PR, as the dashboard links it. */
export interface PullRef {
  readonly number: number;
  readonly url: string;
}

/** An open PR from a branch of the repo's own, and whether MergeLoop opened it. */
export interface OpenPull extends PullRef {
  /** By this App's bot. */
  readonly ours: boolean;
  /** The branch it merges into. */
  readonly base: string;
  /** Its head commit, as GitHub showed it. */
  readonly head: string;
}

/** A PR a proposal wrote, and the commit it pushed: its branch's head when it wrote the PR. */
export interface Pushed extends PullRef {
  readonly head: string;
}

/** A branch's head, and whether GitHub vouches the App's bot made it. */
export interface BranchHead {
  readonly sha: string;
  /**
   * GitHub signed it as the App's: verified, committed by `web-flow`, the bot its author. Not
   * enough alone: a person's squash-merge of one of MergeLoop's PRs is all three (`ownership`).
   */
  readonly vouched: boolean;
}

/** A git object: a blob's text (a symlink's is its target), or a tree's entries as name and mode. */
export type GitObject =
  | { readonly _tag: "Blob"; readonly text: string }
  | { readonly _tag: "Tree"; readonly entries: ReadonlyArray<readonly [string, number]> }
  /** Another kind, as a submodule's commit: neither a file nor a dir. */
  | { readonly _tag: "Other"; readonly kind: string };

/** A tree entry's mode for a symlink, as GraphQL gives it: `0o120000`. */
export const SYMLINK_MODE = 0o120000;

/** What `objectsAt` found. */
export interface ObjectsAt {
  /** The default branch and its head. No text. */
  readonly head: BranchFile;
  /** Every open PR from the branch asked about, of the repo's own, oldest first: at most 100. */
  readonly pullRequests: ReadonlyArray<OpenPull>;
  /** One per lookup, in order. */
  readonly objects: ReadonlyArray<Option.Option<GitObject>>;
}

/** A change to files, proposed on `branch`, from the head of `base`. */
export interface Proposal {
  readonly base: { readonly branch: string; readonly sha: string };
  /** Paths and their text. */
  readonly files: ReadonlyArray<readonly [string, string]>;
  /** Paths the change deletes. */
  readonly removed: ReadonlyArray<string>;
  readonly branch: string;
  readonly title: string;
  readonly body: string;
}

/**
 * The branch, or the PR from it, is not MergeLoop's: a person's, or another App's. Nothing was
 * written. `why` says which, for the user.
 */
export class NotMergeLoops extends Schema.TaggedError<NotMergeLoops>()("NotMergeLoops", {
  why: Schema.String,
}) {}

/** GitHub refused the push itself, as a ruleset or a branch's protection does: `why` is its word. */
export class PushRefused extends Schema.TaggedError<PushRefused>()("PushRefused", {
  why: Schema.String,
}) {}

/** A proposal's failure: GitHub's, or the branch or a PR not MergeLoop's, or the push refused. */
export type ProposalError = GitHubError | NotMergeLoops | PushRefused;

/** A file at the head of the default branch: `DEFAULT_BRANCH_FILE` of the Rust. */
export const DEFAULT_BRANCH_FILE = `query($owner: String!, $name: String!, $path: String!) {
    repository(owner: $owner, name: $name) {
      defaultBranchRef { name target { oid ... on Commit {
        file(path: $path) { object { ... on Blob { text } } }
      } } }
    }
  }`;

/** `path` on a branch, by its expression: `branch_file`'s query of the Rust. */
export const BRANCH_FILE = `query($owner: String!, $name: String!, $expr: String!) {
            repository(owner: $owner, name: $name) { object(expression: $expr) { ... on Blob { text } } }
          }`;

/**
 * `objects_at`'s query of the Rust, each lookup as `o0`, `o1`: each open PR from `$head` names
 * its author, base and head too, and up to 100 of them. Differs on purpose: the Rust reads 10,
 * without them.
 */
export const objectsAtQuery = (lookups: ReadonlyArray<readonly [string, string]>): string => {
  const fields = lookups.map(
    ([rev, path], i) =>
      `o${i}: object(expression: ${JSON.stringify(`${rev}:${path}`)}) { __typename ... on Blob { text } ... on Tree { entries { name mode } } }`,
  );
  return `query($owner: String!, $name: String!, $head: String!) { repository(owner: $owner, name: $name) {
              defaultBranchRef { name target { oid } }
              pullRequests(headRefName: $head, states: OPEN, first: 100) { nodes { number url isCrossRepository baseRefName headRefOid author { __typename login } } }
              ${fields.join("\n")} } }`;
};

const vars = (repo: RepoName, more: { readonly [k: string]: Json } = {}): Json => ({
  owner: repo.owner,
  name: repo.name,
  ...more,
});

const required = <A>(value: A | undefined, context: string): Effect.Effect<A, GitHubFailed> =>
  value === undefined ? Effect.fail(new GitHubFailed({ reason: context })) : Effect.succeed(value);

/** A repo GitHub does not show: the `NOT_FOUND` the query lets through. */
const repository = (data: Json, repo: RepoName): Effect.Effect<Json, GitHubNotFound> =>
  isNull(at(data, "repository"))
    ? Effect.fail(new GitHubNotFound({ what: `repo ${repo.toString()}` }))
    : Effect.succeed(at(data, "repository"));

/** The default branch's name and head, which every repo with a commit has. */
const defaultBranch = (r: Json) =>
  Effect.all({
    branch: required(str(at(r, "defaultBranchRef", "name")), "the repo has no default branch"),
    sha: required(str(at(r, "defaultBranchRef", "target", "oid")), "trunk sha"),
  });

/** Whether an author, as REST or GraphQL names one, is this App's bot. */
export const isOurBot = (
  app: App_,
  type: Json,
  login: Json,
  graphql: boolean,
): Effect.Effect<boolean, GitHubError> => {
  const name = str(login);
  if (type !== "Bot" || name === undefined) return Effect.succeed(false);
  // REST names a bot `<slug>[bot]`; GraphQL by its slug, taken either way here.
  return Effect.map(
    app.botLogin,
    (bot) =>
      Str.eqIgnoreAsciiCase(name, bot) || (graphql && Str.eqIgnoreAsciiCase(`${name}[bot]`, bot)),
  );
};

/**
 * The repo's config file on its default branch, at the first of `CONFIG_PATH_ALL` that has one.
 *
 * Requests: 1.
 */
export const configFile = (api: Api_, repo: RepoName): Effect.Effect<ConfigFile, GitHubError> =>
  Effect.gen(function* () {
    const data = yield* api.graphqlMissingOk("config file", Q.CONFIG_FILE, vars(repo));
    const r = yield* repository(data, repo);
    const { branch, sha } = yield* defaultBranch(r);
    const texts = RepoConfig.CONFIG_PATH_ALL.map((_, i) =>
      str(at(r, "defaultBranchRef", "target", `c${i}`, "object", "text")),
    );
    const found = Math.max(
      0,
      texts.findIndex((t) => t !== undefined),
    );
    return {
      at: RepoConfig.CONFIG_PATH_ALL[found] ?? "current",
      file: { branch, sha, text: Option.fromUndefinedOr(texts[found]) },
    };
  });

/**
 * `path` at the head of the default branch: a symlink's text is its target, a dir has none.
 *
 * Requests: 1.
 */
export const defaultBranchFile = (
  api: Api_,
  repo: RepoName,
  path: string,
): Effect.Effect<BranchFile, GitHubError> =>
  Effect.gen(function* () {
    const data = yield* api.graphqlMissingOk(
      "default branch file",
      DEFAULT_BRANCH_FILE,
      vars(repo, { path }),
    );
    const r = yield* repository(data, repo);
    const { branch, sha } = yield* defaultBranch(r);
    return {
      branch,
      sha,
      text: Option.fromUndefinedOr(
        str(at(r, "defaultBranchRef", "target", "file", "object", "text")),
      ),
    };
  });

/**
 * `path` on `branch`, or `None` when either is missing.
 *
 * Requests: 1.
 */
export const branchFile = (
  api: Api_,
  repo: RepoName,
  branch: string,
  path: string,
): Effect.Effect<Option.Option<string>, GitHubError> =>
  Effect.map(
    api.graphqlMissingOk(
      "branch file",
      BRANCH_FILE,
      vars(repo, { expr: `refs/heads/${branch}:${path}` }),
    ),
    (data) => Option.fromUndefinedOr(str(at(data, "repository", "object", "text"))),
  );

const gitObject = (o: Json): Option.Option<GitObject> => {
  const kind = at(o, "__typename");
  switch (kind) {
    case null:
      return Option.none();
    case "Blob":
      return Option.some({ _tag: "Blob", text: str(at(o, "text")) ?? "" });
    case "Tree":
      return Option.some({
        _tag: "Tree",
        entries: (arr(at(o, "entries")) ?? []).flatMap((e) => {
          const name = str(at(e, "name"));
          const mode = u64(at(e, "mode"));
          return name === undefined || mode === undefined ? [] : [[name, mode] as const];
        }),
      });
    default:
      return Option.some({ _tag: "Other", kind: str(kind) ?? "unknown" });
  }
};

/**
 * The objects at `lookups`, each a git ref and a path (`HEAD` the default branch), in one
 * query, with the default branch's head and every open PR of the repo's own from `prBranch`. A
 * missing ref or path is `None`. A fork's PR may have a branch of the same name: only the repo's
 * own counts.
 *
 * Requests: 1, and the bot's login, 1, once, when a PR is a bot's.
 */
export const objectsAt = (
  api: Api_,
  app: App_,
  repo: RepoName,
  lookups: ReadonlyArray<readonly [string, string]>,
  prBranch: string,
): Effect.Effect<ObjectsAt, GitHubError> =>
  Effect.gen(function* () {
    const data = yield* api.graphqlMissingOk(
      "objects at",
      objectsAtQuery(lookups),
      vars(repo, { head: prBranch }),
    );
    const r = yield* repository(data, repo);
    const head = yield* defaultBranch(r);
    const pullRequests: Array<OpenPull> = [];
    const nodes = arr(at(r, "pullRequests", "nodes")) ?? [];
    // A full page may hide the repo's own behind forks' of the same name: none is read as all.
    if (nodes.length >= 100) {
      return yield* new GitHubFailed({ reason: `the open PRs from ${prBranch}: 100 or more` });
    }
    for (const p of nodes) {
      const number = u64(at(p, "number"));
      if (at(p, "isCrossRepository") !== false || number === undefined) continue;
      pullRequests.push({
        number,
        url: str(at(p, "url")) ?? "",
        base: str(at(p, "baseRefName")) ?? "",
        head: str(at(p, "headRefOid")) ?? "",
        ours: yield* isOurBot(app, at(p, "author", "__typename"), at(p, "author", "login"), true),
      });
    }
    return {
      head: { ...head, text: Option.none() },
      pullRequests,
      objects: lookups.map((_, i) => gitObject(at(r, `o${i}`))),
    };
  });

/**
 * Every open PR from `branch` of the repo's own, oldest first, and whether MergeLoop opened each.
 * GitHub lists at most 100 a page: more than 100 from one branch is a failure, never a part.
 *
 * Requests: 1, and the bot's login, 1, once, when a PR is a bot's.
 */
export const openPrs = (
  api: Api_,
  app: App_,
  repo: RepoName,
  branch: string,
): Effect.Effect<ReadonlyArray<OpenPull>, GitHubError> =>
  Effect.gen(function* () {
    const what = `the open PRs from ${branch}`;
    const prs =
      arr(
        yield* api.rest(
          "GET",
          `/repos/${repo.toString()}/pulls?state=open&head=${repo.owner}:${branch}&per_page=100`,
        ),
      ) ?? [];
    if (prs.length >= 100) return yield* new GitHubFailed({ reason: `${what}: 100 or more` });
    const out: Array<OpenPull> = [];
    for (const pr of prs) {
      const number = u64(at(pr, "number"));
      const url = str(at(pr, "html_url"));
      if (number === undefined || url === undefined) {
        return yield* new GitHubFailed({ reason: `${what}: a PR without its number` });
      }
      out.push({
        number,
        url,
        base: str(at(pr, "base", "ref")) ?? "",
        head: str(at(pr, "head", "sha")) ?? "",
        ours: yield* isOurBot(app, at(pr, "user", "type"), at(pr, "user", "login"), false),
      });
    }
    return out;
  });

/** `branch` as one segment of a path: GitHub reads `mergeloop/config` there as `mergeloop%2Fconfig`. */
const segment = (branch: string) => part(branch, `branch ${JSON.stringify(branch)}`);

/**
 * `branch`'s head, and whether GitHub vouches the bot made it: verified, signed by GitHub as its
 * committer (`web-flow`), authored by the bot. `None` for no branch.
 *
 * Requests: 1, and the bot's login, 1, once, when the commit is a bot's.
 */
export const branchHead = (
  api: Api_,
  app: App_,
  repo: RepoName,
  branch: string,
): Effect.Effect<Option.Option<BranchHead>, GitHubError> =>
  Effect.gen(function* () {
    const what = `GET branch ${branch}`;
    const res = yield* api.request(
      "GET",
      `/repos/${repo.toString()}/branches/${yield* segment(branch)}`,
    );
    if (res.status === 404) return Option.none();
    if (!ok(res)) return yield* statusError(what, res);
    const sha = yield* required(str(at(res.body, "commit", "sha")), `${what}: no head`);
    const commit = at(res.body, "commit");
    const vouched =
      at(commit, "commit", "verification", "verified") === true &&
      at(commit, "committer", "login") === "web-flow";
    return Option.some({
      sha,
      vouched:
        vouched &&
        (yield* isOurBot(app, at(commit, "author", "type"), at(commit, "author", "login"), false)),
    });
  });

/**
 * Creates a blob of `content`, bytes or a string's UTF-8 bytes, base64 as the Rust sends them.
 *
 * Requests: 1. Retried: a blob is its content's, so a repeat makes the same one.
 */
export const createBlob = (
  api: Api_,
  repo: RepoName,
  content: Uint8Array | string,
): Effect.Effect<string, GitHubError> =>
  Effect.flatMap(
    api.rest(
      "POST",
      `/repos/${repo.toString()}/git/blobs`,
      { content: Base64.encode(content), encoding: "base64" },
      { retries: true },
    ),
    (r) => required(str(at(r, "sha")), "blob sha"),
  );

/**
 * One entry of a tree to make: a blob's sha (a file, `100644` or `100755`, or a symlink,
 * `120000`), a commit's for a submodule (`160000`, type `commit`), or `null` to delete the path.
 */
export interface TreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly type: "blob" | "commit";
  readonly sha: string | null;
}

/** GitHub gave up on a tree for taking too long: a 422 that says so, and asks for a smaller one. */
const timedOut = (res: Response): boolean =>
  res.status === 422 && (str(at(res.body, "message")) ?? "").toLowerCase().includes("timed out");

/**
 * `baseTree` with `entries` applied; none is `baseTree`, as GitHub refuses a tree with none. When
 * GitHub times out on many entries, each half goes on the tree the half before made.
 *
 * Requests: 1 a chunk; at most 2 × entries - 1. Retried: a tree is its content's.
 */
export const createTree = (
  api: Api_,
  repo: RepoName,
  baseTree: string,
  entries: ReadonlyArray<TreeEntry>,
): Effect.Effect<string, GitHubError> =>
  Effect.gen(function* () {
    let tree = baseTree;
    const chunks: Array<ReadonlyArray<TreeEntry>> = [entries];
    const path = `/repos/${repo.toString()}/git/trees`;
    for (let chunk = chunks.pop(); chunk !== undefined; chunk = chunks.pop()) {
      if (chunk.length === 0) continue;
      const res = yield* api.request(
        "POST",
        path,
        { base_tree: tree, tree: chunk as unknown as Json },
        { retries: true },
      );
      if (ok(res)) {
        tree = yield* required(str(at(res.body, "sha")), "tree sha");
      } else if (timedOut(res) && chunk.length > 1) {
        const half = Math.floor(chunk.length / 2);
        chunks.push(chunk.slice(half), chunk.slice(0, half));
      } else {
        return yield* statusError(`POST ${path}`, res);
      }
    }
    return tree;
  });

/**
 * A commit of `tree` on `parent`, with no author or committer, so GitHub makes it the App's bot's,
 * and signs it.
 *
 * Requests: 1. Retried: a repeat makes another commit no ref points at.
 */
export const createCommit = (
  api: Api_,
  repo: RepoName,
  message: string,
  tree: string,
  parent: string,
): Effect.Effect<string, GitHubError> => createCommitOf(api, repo, message, tree, [parent]);

/**
 * `createCommit` on each of `parents`, the first parent first: the Rust's `create_commit_of`, as
 * for a merge commit. At least one parent: a root commit is never what publishing makes.
 *
 * Requests: 1. Retried: a repeat makes another commit no ref points at.
 */
export const createCommitOf = (
  api: Api_,
  repo: RepoName,
  message: string,
  tree: string,
  parents: ReadonlyArray<string>,
): Effect.Effect<string, GitHubError> =>
  parents.length === 0
    ? Effect.fail(new GitHubFailed({ reason: "create a commit: no parent" }))
    : Effect.flatMap(
        api.rest(
          "POST",
          `/repos/${repo.toString()}/git/commits`,
          { message, tree, parents: [...parents] },
          { retries: true },
        ),
        (r) => required(str(at(r, "sha")), "commit sha"),
      );

const commitTree = (api: Api_, repo: RepoName, sha: string) =>
  Effect.flatMap(api.rest("GET", `/repos/${repo.toString()}/git/commits/${sha}`), (r) =>
    required(str(at(r, "tree", "sha")), "commit tree"),
  );

/** `update_branches` of the Rust: the moves, all or none, each from its `beforeOid`. */
export const UPDATE_REFS = `mutation($repo: ID!, $updates: [RefUpdate!]!) {
            updateRefs(input: { repositoryId: $repo, refUpdates: $updates }) { clientMutationId }
        }`;

/** GitHub's own word on a refused write, cut: never the whole of its answer. */
const said = (message: string | undefined, status: number) =>
  (message ?? `${status}`).slice(0, 300);

const madeMeanwhile = (branch: string) =>
  new NotMergeLoops({
    why: `A branch \`${branch}\` was made while MergeLoop wrote it: MergeLoop leaves it alone.`,
  });

const movedMeanwhile = (branch: string) =>
  new NotMergeLoops({
    why: `\`${branch}\` moved while MergeLoop wrote it: another proposal, or someone, pushed to it first.`,
  });

/** GitHub's failure, not its answer: the plain 500, its body only logged. */
const failed = (what: string, status: number) => new GitHubFailed({ reason: `${what}: ${status}` });

/**
 * Pushes `commit` to `branch`, which the read found at `read`: created when it was absent, and
 * stopped if it is there now; moved from exactly `read` when it was there, and stopped if it
 * moved. Only GitHub's considered refusal of the push (a 422 or 403 creating it, an error in the
 * answer of a move) is `PushRefused`; a 5xx, a lost reply or a timeout is GitHub failing, not
 * saying no: `GitHubFailed`, once the branch is read and found not at `commit`.
 *
 * Requests: absent, 1; there, the move 1, retried as a repeat of a move that went through finds
 * the branch at `commit`; and when the move does not answer done, the branch again 1. Creating is
 * sent once.
 */
const pushBranch = (
  api: Api_,
  app: App_,
  repo: RepoName,
  repoId: string,
  branch: string,
  read: Option.Option<string>,
  commit: string,
): Effect.Effect<void, ProposalError> =>
  Effect.gen(function* () {
    if (Option.isNone(read)) {
      const res = yield* api.request(
        "POST",
        `/repos/${repo.toString()}/git/refs`,
        { ref: `refs/heads/${branch}`, sha: commit },
        { retries: false },
      );
      if (ok(res)) return;
      const message = str(at(res.body, "message"));
      if (res.status === 422 && (message ?? "").includes("already exists")) {
        return yield* madeMeanwhile(branch);
      }
      if (res.status === 422 || res.status === 403) {
        return yield* new PushRefused({ why: said(message, res.status) });
      }
      return yield* writeError(`create branch ${branch}`, res);
    }
    const res = yield* api.request(
      "POST",
      "/graphql",
      graphqlBody(UPDATE_REFS, {
        repo: repoId,
        updates: [
          { name: `refs/heads/${branch}`, beforeOid: read.value, afterOid: commit, force: true },
        ],
      }),
      { retries: true },
    );
    const errors = arr(at(res.body, "errors"));
    const none = errors === undefined || errors.length === 0;
    // Done only where the answer holds the mutation's object.
    if (ok(res) && none && obj(at(res.body, "data", "updateRefs")) !== undefined) return;
    // Moved by someone, or by this very move gone through before a lost reply, or not moved.
    const now = Option.map(yield* branchHead(api, app, repo, branch), (h) => h.sha);
    if (Option.contains(now, commit)) return;
    if (!Option.contains(now, read.value)) return yield* movedMeanwhile(branch);
    if (!ok(res)) return yield* failed("update refs", res.status);
    if (none) {
      return yield* new GitHubFailed({ reason: "update refs: the answer has no updateRefs" });
    }
    return yield* new PushRefused({ why: said(str(at(errors, 0, "message")), res.status) });
  });

/** The PR's number and page, from GitHub's answer. */
const pullRef = (pr: Json, what: string): Effect.Effect<PullRef, GitHubFailed> =>
  Effect.gen(function* () {
    const number = yield* required(u64(at(pr, "number")), `${what}: GitHub returned no PR`);
    const url = yield* required(str(at(pr, "html_url")), `${what}: GitHub returned no PR`);
    return { number, url };
  });

/**
 * The PR's title and body set; its answer must show it still open into `base`: one closed or
 * retargeted meanwhile is left, and the proposal stops before anything more, as a label.
 */
const updatePull = (api: Api_, repo: RepoName, number: number, p: Proposal) =>
  Effect.gen(function* () {
    const pr = yield* api.rest("PATCH", `/repos/${repo.toString()}/pulls/${number}`, {
      title: p.title,
      body: p.body,
    });
    if (at(pr, "state") !== "open" || at(pr, "base", "ref") !== p.base.branch) {
      return yield* new NotMergeLoops({
        why: `PR #${number} from \`${p.branch}\` was closed or retargeted while MergeLoop wrote it: MergeLoop leaves it as it is.`,
      });
    }
    return yield* pullRef(pr, `update PR ${number}`);
  });

const notOursPull = (branch: string) =>
  new NotMergeLoops({
    why: `A PR from \`${branch}\` is open that MergeLoop did not open: MergeLoop leaves it alone.`,
  });

const notOursBranch = (branch: string) =>
  new NotMergeLoops({
    why: `A branch \`${branch}\` is there that MergeLoop did not make: MergeLoop leaves it alone.`,
  });

/** MergeLoop's record of its own pushes failed: the plain 500. */
export class LedgerFailed extends Schema.TaggedError<LedgerFailed>()("LedgerFailed", {
  reason: Schema.String,
}) {}

/**
 * What MergeLoop knows of the commits it made, for one repo: the caller's store. A commit is
 * recorded, for its branch, before it is pushed, so a cut after the push still knows it.
 */
export interface Ledger {
  readonly made: (branch: string, sha: string) => Effect.Effect<boolean, LedgerFailed>;
  readonly record: (branch: string, sha: string) => Effect.Effect<void, LedgerFailed>;
}

/** A branch as `ownership` read it: every open PR from it, and its head, if it is there. */
export interface Ownership {
  readonly prs: ReadonlyArray<OpenPull>;
  readonly head: Option.Option<string>;
}

/**
 * The one decision that `branch` is MergeLoop's, as read now: every open PR from it, of the
 * repo's own, is the App's bot's; and its head, if it is there, is a commit GitHub vouches for as
 * the bot's that MergeLoop recorded, before pushing it, for this very branch of this very repo.
 * Anything else is `NotMergeLoops`. Every write to the branch, to a PR from it, or to its labels
 * goes through it first.
 *
 * Requests: 2, and the bot's login, 1, once. The ledger: 1 read, when the branch is there.
 */
export const ownership = (
  api: Api_,
  app: App_,
  repo: RepoName,
  branch: string,
  ledger: Ledger,
): Effect.Effect<Ownership, GitHubError | NotMergeLoops | LedgerFailed> =>
  Effect.gen(function* () {
    const prs = yield* openPrs(api, app, repo, branch);
    if (prs.some((pr) => !pr.ours)) return yield* notOursPull(branch);
    const head = yield* branchHead(api, app, repo, branch);
    if (Option.isNone(head)) return { prs, head: Option.none() };
    if (!head.value.vouched || !(yield* ledger.made(branch, head.value.sha))) {
      return yield* notOursBranch(branch);
    }
    return { prs, head: Option.some(head.value.sha) };
  });

/** The branch still at `commit`: a PR is written, and stays written, only while it is. */
const stillAt = (api: Api_, app: App_, repo: RepoName, branch: string, commit: string) =>
  Effect.flatMap(branchHead(api, app, repo, branch), (now) =>
    Option.contains(
      Option.map(now, (h) => h.sha),
      commit,
    )
      ? Effect.void
      : Effect.fail(movedMeanwhile(branch)),
  );

/**
 * Commits the files on `branch`, from the head of `p.base`, and opens a PR from it into
 * `p.base.branch`, or updates MergeLoop's open one into it: the branch's content is replaced.
 * Only a branch and PRs that are MergeLoop's (`ownership`) are written to, and the branch only as
 * read; anything else is `NotMergeLoops` or `PushRefused`, nothing more written. The commit's
 * message is the PR's title, as the Rust's: nothing of the body, nor of anything read from GitHub.
 *
 * In order: `ownership` (2, the bot's login 1, once; the ledger 1); the repo's id (1); a blob per
 * file, the base commit's tree (1), the tree (at most 2 × (files + removed) - 1), the commit
 * (1); the ledger's record (1); the push (1; or, the branch there, 1 and on its failure 1); the
 * branch again (1), which must be at the commit pushed; the PR's update (1), or its opening (1),
 * and on that one's 422 the open PRs again (1) and the update (1); the branch again (1). At most
 * 13 + files + 2 × (files + removed) - 1 requests, and 2 ledger calls.
 *
 * Safe to cut between any two: before the push nothing shows but the ledger's row; after it, the
 * branch is at a commit MergeLoop recorded, with no PR showing it, which the next proposal reads
 * as MergeLoop's and moves from that head; the PR is opened once, as GitHub refuses a second of
 * the same head and base, which is read and updated.
 *
 * Two proposals at once: the one whose push finds the branch moved stops. One overtaken between
 * its push and its PR's write stops before the write; one overtaken after the write stops too,
 * and its PR may then say what its own push held, not the later one's: that, and a request whose
 * read of the open PRs is a moment old, wait for a repo's writes to go one at a time.
 */
export const proposeFile = (
  api: Api_,
  app: App_,
  repo: RepoName,
  p: Proposal,
  ledger: Ledger,
): Effect.Effect<Pushed, ProposalError | LedgerFailed> =>
  Effect.gen(function* () {
    const own = yield* ownership(api, app, repo, p.branch, ledger);
    const repoId = yield* required(
      str(at(yield* api.rest("GET", `/repos/${repo.toString()}`), "node_id")),
      "the repo's node id",
    );

    const entries: Array<TreeEntry> = [];
    for (const [path, text] of p.files) {
      entries.push({ path, mode: "100644", type: "blob", sha: yield* createBlob(api, repo, text) });
    }
    for (const path of p.removed) entries.push({ path, mode: "100644", type: "blob", sha: null });
    const baseTree = yield* commitTree(api, repo, p.base.sha);
    const tree = yield* createTree(api, repo, baseTree, entries);
    const commit = yield* createCommit(api, repo, p.title, tree, p.base.sha);
    yield* ledger.record(p.branch, commit);
    yield* pushBranch(api, app, repo, repoId, p.branch, own.head, commit);

    yield* stillAt(api, app, repo, p.branch, commit);
    const into = own.prs.find((pr) => pr.base === p.base.branch);
    const written = yield* Effect.gen(function* () {
      if (into !== undefined) return yield* updatePull(api, repo, into.number, p);
      const what = `open a PR from ${p.branch}`;
      const res = yield* api.request(
        "POST",
        `/repos/${repo.toString()}/pulls`,
        { title: p.title, body: p.body, head: p.branch, base: p.base.branch },
        { retries: false },
      );
      if (ok(res)) return yield* pullRef(res.body, what);
      const exists =
        res.status === 422 &&
        (arr(at(res.body, "errors")) ?? []).some((e) =>
          (str(at(e, "message")) ?? "").startsWith("A pull request already exists"),
        );
      if (!exists) return yield* writeError(what, res);
      const again = yield* openPrs(api, app, repo, p.branch);
      if (again.some((pr) => !pr.ours)) return yield* notOursPull(p.branch);
      const made = again.find((pr) => pr.base === p.base.branch);
      if (made === undefined) return yield* writeError(what, res);
      return yield* updatePull(api, repo, made.number, p);
    });
    yield* stillAt(api, app, repo, p.branch, commit);
    return { ...written, head: commit };
  }).pipe(Effect.withSpan("github.proposeFile"));

/** The reads and the proposal of this module, as one installation. */
export class RepoFiles extends Context.Service<
  RepoFiles,
  {
    readonly configFile: (repo: RepoName) => Effect.Effect<ConfigFile, GitHubError>;
    readonly defaultBranchFile: (
      repo: RepoName,
      path: string,
    ) => Effect.Effect<BranchFile, GitHubError>;
    readonly branchFile: (
      repo: RepoName,
      branch: string,
      path: string,
    ) => Effect.Effect<Option.Option<string>, GitHubError>;
    readonly objectsAt: (
      repo: RepoName,
      lookups: ReadonlyArray<readonly [string, string]>,
      prBranch: string,
    ) => Effect.Effect<ObjectsAt, GitHubError>;
    readonly openPrs: (
      repo: RepoName,
      branch: string,
    ) => Effect.Effect<ReadonlyArray<OpenPull>, GitHubError>;
    readonly branchHead: (
      repo: RepoName,
      branch: string,
    ) => Effect.Effect<Option.Option<BranchHead>, GitHubError>;
    readonly ownership: (
      repo: RepoName,
      branch: string,
      ledger: Ledger,
    ) => Effect.Effect<Ownership, GitHubError | NotMergeLoops | LedgerFailed>;
    readonly proposeFile: (
      repo: RepoName,
      p: Proposal,
      ledger: Ledger,
    ) => Effect.Effect<Pushed, ProposalError | LedgerFailed>;
  }
>()("@mergeloop/github/RepoFiles") {
  /** As the installation `Tokens` acts for; the bot's login read through `App`. */
  static readonly layer = Layer.effect(
    RepoFiles,
    Effect.gen(function* () {
      const api = yield* Api;
      const app = yield* App;
      return RepoFiles.of({
        configFile: (repo) => configFile(api, repo),
        defaultBranchFile: (repo, path) => defaultBranchFile(api, repo, path),
        branchFile: (repo, branch, path) => branchFile(api, repo, branch, path),
        objectsAt: (repo, lookups, prBranch) => objectsAt(api, app, repo, lookups, prBranch),
        openPrs: (repo, branch) => openPrs(api, app, repo, branch),
        branchHead: (repo, branch) => branchHead(api, app, repo, branch),
        ownership: (repo, branch, ledger) => ownership(api, app, repo, branch, ledger),
        proposeFile: (repo, p, ledger) => proposeFile(api, app, repo, p, ledger),
      });
    }),
  ).pipe(Layer.provide(Api.layer));
}
