// The Rust's `push_recheck`: a new commit of a head's tree on it, its branch moved there, for the
// checks to run again: one PR's re-check (`adapter.ts`). A stack layer's re-check only creates its
// commit, which moves with every layer (`stackRun.ts`).
import { type RepoName, Trailers } from "@mergeloop/core";
import { type GitData, type GitHub, isBudgetExceeded } from "@mergeloop/github";
import * as Effect from "effect/Effect";

export interface RecheckDeps {
  readonly repo: RepoName;
  readonly repoNodeId: Effect.Effect<string, unknown>;
  readonly github: Pick<GitHub["Service"], "branchSha" | "commit" | "commitTree">;
  readonly gitData: Pick<GitData["Service"], "createCommit" | "forceUpdateBranch">;
}

/** What became of a re-check of `head`: its commit on the branch, the branch moved, or neither. */
export type Rechecked =
  | { readonly kind: "pushed"; readonly sha: string }
  | { readonly kind: "moved" }
  | { readonly kind: "failed"; readonly reason: string };

/**
 * Pushes a re-check of `head` on `branch`. Safe to replay: a branch already at a commit an earlier
 * try made is that try's (made on `head` alone, of its tree, with the re-check's message, read by
 * its sha, which never lags a push), never moved by anyone else, and no second commit is made.
 */
export const pushRecheck = (
  deps: RecheckDeps,
  branch: string,
  head: string,
): Effect.Effect<Rechecked, unknown> =>
  Effect.gen(function* () {
    const { repo, github, gitData } = deps;
    const tree = yield* github.commitTree(repo, head);
    const moved = (now: string) =>
      Effect.map(
        github.commit(repo, now),
        (c): Rechecked =>
          c.parents.length === 1 &&
          c.parents[0] === head &&
          c.tree === tree &&
          c.message === Trailers.RECHECK_MESSAGE
            ? { kind: "pushed", sha: now }
            : { kind: "moved" },
      );
    const now = yield* github.branchSha(repo, branch);
    if (now !== head) return yield* moved(now);
    const sha = yield* gitData.createCommit(repo, Trailers.RECHECK_MESSAGE, tree, [head]);
    const node = yield* deps.repoNodeId;
    const updated = yield* Effect.result(gitData.forceUpdateBranch(node, branch, head, sha));
    if (updated._tag === "Success") return { kind: "pushed", sha };
    const e = updated.failure;
    // A rate limit, or the call's own budget spent: no answer about the branch. The step fails as
    // it is, and is asked again once GitHub takes calls.
    if (e._tag === "GitHubRateLimited" || isBudgetExceeded(e)) return yield* Effect.fail(e);
    // The move is refused when the branch moved: the author pushed, or a try before this one.
    const after = yield* github.branchSha(repo, branch);
    if (after !== head) return yield* moved(after);
    const why = e._tag === "GitHubFailed" ? e.reason : "not found";
    return { kind: "failed", reason: `publishing failed: ${why}` };
  });
