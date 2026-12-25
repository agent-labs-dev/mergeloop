// The Git Data API and the ref and title writes that publishing a job's result needs, as one
// installation: `create_blob`, `create_tree`, `create_commit_of`, `create_ref`, `delete_ref`,
// `update_branches`, `force_update_branch` and `set_title` of `crates/github/src/repo.rs`.
//
// Its own service, not more methods of `GitHub`: the queue's interface stays as it is, and what
// publishes asks for this alone.
//
// Retries follow `writes/index.ts`: blobs, trees and commits are their content's, so a repeat
// makes the same object, or one no ref points at; deleting a ref and setting a title set a state;
// `updateRefs` moves each branch only from its `beforeOid`, so a repeat of a move that went
// through fails rather than moving it twice. Creating a ref is sent once.
import type { PrNumber, RepoName } from "@mergeloop/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { type GitHubError, GitHubFailed } from "./errors.ts";
import { createBlob, createCommitOf, createTree, type TreeEntry, UPDATE_REFS } from "./files.ts";
import { Api, statusError } from "./http/Api.ts";
import { refPath } from "./http/paths.ts";
import { at, obj, str } from "./wire/json.ts";
import { ok, writeError } from "./writes/failure.ts";

type Api_ = Api["Service"];

export type GitTreeEntry = TreeEntry;

/** One branch's move: from exactly `before` to `after`; `force` when `after` need not descend. */
export interface BranchMove {
  readonly branch: string;
  readonly before: string;
  readonly after: string;
  readonly force: boolean;
}

/**
 * `name` as a full ref (`refs/<a>/<b>…`, at least two segments, as GitHub requires): its path
 * without `refs/`, or a failure. Every segment must be there and none `.` or `..`, so the request
 * cannot name another ref.
 */
const fullRef = (what: string, name: string): Effect.Effect<string, GitHubFailed> => {
  const rest = name.startsWith("refs/") ? name.slice("refs/".length) : undefined;
  const segments = rest?.split("/") ?? [];
  return rest !== undefined &&
    segments.length >= 2 &&
    segments.every((s) => s !== "" && s !== "." && s !== "..")
    ? Effect.succeed(rest)
    : Effect.fail(new GitHubFailed({ reason: `${what}: \`${name}\` is not a full ref` }));
};

/**
 * A commit's id: 40 hex digits, or 64 in a SHA-256 repository, and not all zeros, which to
 * `updateRefs` means "no ref": a move with it would delete the branch or create one.
 */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const isCommit = (oid: string): boolean => COMMIT.test(oid) && !/^0+$/.test(oid);

/**
 * Creates the full ref `name` at `sha`, as one outside `refs/heads/` on which no workflow runs.
 * Sent once; a repeat after a lost reply is whole: GitHub refuses it, the ref existing (422), and
 * the ref is read; at `sha`, it is the one this created, or as good; anywhere else, the refusal
 * is the failure.
 *
 * Requests: 1; 2 when it was there.
 */
const createRef = (
  api: Api_,
  repo: RepoName,
  name: string,
  sha: string,
): Effect.Effect<void, GitHubError> =>
  Effect.gen(function* () {
    const what = `create ref ${name}`;
    const path = yield* fullRef(what, name);
    const res = yield* api.request(
      "POST",
      `/repos/${repo.toString()}/git/refs`,
      { ref: name, sha },
      { retries: false },
    );
    if (ok(res)) return;
    const exists =
      res.status === 422 && (str(at(res.body, "message")) ?? "").includes("already exists");
    if (exists) {
      const now = yield* api.rest(
        "GET",
        `/repos/${repo.toString()}/git/ref/${yield* refPath(path)}`,
      );
      if (str(at(now, "object", "sha")) === sha) return;
    }
    return yield* writeError(what, res);
  });

/**
 * Deletes the full ref `name`, if it is there: one gone already (404, or a 422 saying it does
 * not exist) succeeds; any other refusal, a ruleset's or a protection's, is a failure. Retried:
 * deleting a ref deleted is that success.
 *
 * Requests: 1.
 */
const deleteRef = (api: Api_, repo: RepoName, name: string): Effect.Effect<void, GitHubError> =>
  Effect.gen(function* () {
    const what = `delete ref ${name}`;
    const path = yield* fullRef(what, name);
    const res = yield* api.request(
      "DELETE",
      `/repos/${repo.toString()}/git/refs/${yield* refPath(path)}`,
    );
    const gone =
      res.status === 404 ||
      (res.status === 422 && (str(at(res.body, "message")) ?? "").includes("does not exist"));
    if (ok(res) || gone) return;
    return yield* statusError(what, res);
  });

/**
 * Makes each move, all or none: `updateRefs` is atomic. It fails if a branch is not at its
 * `before`, also one whose `after` is the same. Each move is from one commit to another: any
 * other value is refused before anything is sent. No moves sends nothing. Moved only when the
 * answer holds the mutation's object: an answer without it, errors or not, is a failure.
 *
 * Requests: 1.
 */
const updateBranches = (
  api: Api_,
  repoId: string,
  moves: ReadonlyArray<BranchMove>,
): Effect.Effect<void, GitHubError> => {
  const bad = moves.find((m) => !isCommit(m.before) || !isCommit(m.after));
  if (bad !== undefined) {
    return Effect.fail(
      new GitHubFailed({
        reason: `update refs: ${bad.branch} must move from one commit to another`,
      }),
    );
  }
  return moves.length === 0
    ? Effect.void
    : Effect.flatMap(
        api.graphql("update refs", UPDATE_REFS, {
          repo: repoId,
          updates: moves.map((m) => ({
            name: `refs/heads/${m.branch}`,
            beforeOid: m.before,
            afterOid: m.after,
            force: m.force,
          })),
        }),
        (data) =>
          obj(at(data, "updateRefs")) === undefined
            ? Effect.fail(new GitHubFailed({ reason: "update refs: the answer has no updateRefs" }))
            : Effect.void,
      );
};

/**
 * Sets the PR's title. Retried: it sets a state.
 *
 * Requests: 1.
 */
const setTitle = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  title: string,
): Effect.Effect<void, GitHubError> =>
  Effect.asVoid(api.rest("PATCH", `/repos/${repo.toString()}/pulls/${number}`, { title }));

export class GitData extends Context.Service<
  GitData,
  {
    /** A blob of `content`. Requests: 1. */
    readonly createBlob: (
      repo: RepoName,
      content: Uint8Array,
    ) => Effect.Effect<string, GitHubError>;
    /**
     * `baseTree` with `entries` applied; none is `baseTree`. Halved when GitHub times out.
     * Requests: 1 a chunk; at most 2 × entries - 1.
     */
    readonly createTree: (
      repo: RepoName,
      baseTree: string,
      entries: ReadonlyArray<GitTreeEntry>,
    ) => Effect.Effect<string, GitHubError>;
    /** A commit of `tree` on `parents`, the first first, signed by GitHub. Requests: 1. */
    readonly createCommit: (
      repo: RepoName,
      message: string,
      tree: string,
      parents: ReadonlyArray<string>,
    ) => Effect.Effect<string, GitHubError>;
    readonly createRef: (
      repo: RepoName,
      name: string,
      sha: string,
    ) => Effect.Effect<void, GitHubError>;
    readonly deleteRef: (repo: RepoName, name: string) => Effect.Effect<void, GitHubError>;
    /** `repoId` is the repository's GraphQL node ID. */
    readonly updateBranches: (
      repoId: string,
      moves: ReadonlyArray<BranchMove>,
    ) => Effect.Effect<void, GitHubError>;
    /** Moves `branch` from `before` to `after`, by force; fails if it is not at `before`. */
    readonly forceUpdateBranch: (
      repoId: string,
      branch: string,
      before: string,
      after: string,
    ) => Effect.Effect<void, GitHubError>;
    readonly setTitle: (
      repo: RepoName,
      number: PrNumber,
      title: string,
    ) => Effect.Effect<void, GitHubError>;
  }
>()("@mergeloop/github/GitData") {
  /** As the installation `Tokens` acts for. */
  static readonly layer = Layer.effect(
    GitData,
    Api.useSync((api) =>
      GitData.of({
        createBlob: (repo, content) => createBlob(api, repo, content),
        createTree: (repo, baseTree, entries) => createTree(api, repo, baseTree, entries),
        createCommit: (repo, message, tree, parents) =>
          createCommitOf(api, repo, message, tree, parents),
        createRef: (repo, name, sha) => createRef(api, repo, name, sha),
        deleteRef: (repo, name) => deleteRef(api, repo, name),
        updateBranches: (repoId, moves) => updateBranches(api, repoId, moves),
        forceUpdateBranch: (repoId, branch, before, after) =>
          updateBranches(api, repoId, [{ branch, before, after, force: true }]),
        setTitle: (repo, number, title) => setTitle(api, repo, number, title),
      }),
    ),
  ).pipe(Layer.provide(Api.layer));
}
