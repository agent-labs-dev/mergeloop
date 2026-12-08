// What the read cache reads from GitHub: the `Reads` trait of `crates/mergepatrol/src/cached.rs`.
// The HTTP client implements it in production; a fake in the cache's tests.
import type { PrNumber, RepoConfig, RepoName } from "@mergeloop/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { GitHubError } from "./errors.ts";
import type { SnapshotParts } from "./pullRequest.ts";

export class Reads extends Context.Service<
  Reads,
  {
    /**
     * The repo's config file on its default branch: where it is, and its text, `None` for none.
     * Requests: 1.
     */
    readonly configFile: (repo: RepoName) => Effect.Effect<RepoConfig.ConfigText, GitHubError>;
    /**
     * The repository and its PR nodes, as GraphQL returns them, before they are read: the open
     * PRs with the trigger label and those with the failed label, each once, by number.
     * Requests: 2 to 200, a page per 25 PRs of each label, at most 100 pages each.
     */
    readonly snapshotParts: (
      repo: RepoName,
      labels: RepoConfig.Labels,
    ) => Effect.Effect<SnapshotParts, GitHubError>;
    /**
     * One PR node, as GraphQL returns it: GitHub's JSON, which the cache keeps as it is. A PR
     * that cannot be read, as one deleted, makes the cache read the whole repo again.
     * Requests: 1.
     */
    readonly pullRequestNode: (
      repo: RepoName,
      number: PrNumber,
    ) => Effect.Effect<unknown, GitHubError>;
  }
>()("@mergeloop/github/Reads") {}
