// What the queue needs from GitHub, apart from the rebase job: the `GitHub` trait of
// `crates/mergepatrol/src/github.rs`, method for method. The HTTP client implements it in
// production, through the read cache; a fake in the loop's tests.
import type { CheckFailure, PrNumber, RepoConfig, RepoName } from "@mergeloop/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type { BranchRules, CheckListing, Checks, FailedJob } from "./checks.ts";
import type { GitHubError, GitHubReadError } from "./errors.ts";
import type { BranchMerge, MergeOutcome, PullRequest, RepoSnapshot } from "./pullRequest.ts";

export class GitHub extends Context.Service<
  GitHub,
  {
    /** The GitHub App installation every call acts as. */
    readonly installationId: number;
    /** The repo's config file on its default branch: where it is, and its text, `None` for none. */
    readonly configFile: (repo: RepoName) => Effect.Effect<RepoConfig.ConfigText, GitHubError>;
    /** The repo, its default branch, and its open PRs that carry `labels.trigger` or `labels.failed`. */
    readonly snapshot: (
      repo: RepoName,
      labels: RepoConfig.Labels,
    ) => Effect.Effect<RepoSnapshot, GitHubError>;
    /** A PR, queued or not, its code owners checked against the trunk's. */
    readonly pullRequest: (
      repo: RepoName,
      number: PrNumber,
    ) => Effect.Effect<PullRequest, GitHubReadError>;
    /** The open PRs of a stack, bottom to top. Its merged layers are left out. */
    readonly stackLayers: (
      repo: RepoName,
      stack: PrNumber,
    ) => Effect.Effect<ReadonlyArray<PrNumber>, GitHubReadError>;
    /** The commit `branch` points at. */
    readonly branchSha: (repo: RepoName, branch: string) => Effect.Effect<string, GitHubReadError>;
    /** A PR's head, from its pull ref: where a fork PR's head shows in the repo. */
    readonly pullHead: (repo: RepoName, number: PrNumber) => Effect.Effect<string, GitHubReadError>;
    /** Whether `head` needs a rebase onto `base`: it lacks commits of `base`. */
    readonly behind: (
      repo: RepoName,
      base: string,
      head: string,
    ) => Effect.Effect<boolean, GitHubReadError>;
    /**
     * What `head` changes since it left `base`, as an id a restack keeps. `None` when GitHub does
     * not show the whole diff.
     */
    readonly diffId: (
      repo: RepoName,
      base: string,
      head: string,
    ) => Effect.Effect<Option.Option<string>, GitHubReadError>;
    /**
     * The commits `head` has since it left `base`, oldest first. `None` when they are not one
     * line of commits, or GitHub may list only some.
     */
    readonly commits: (
      repo: RepoName,
      base: string,
      head: string,
    ) => Effect.Effect<Option.Option<ReadonlyArray<string>>, GitHubReadError>;
    /** Whether workflow runs on `sha` wait for a maintainer's approval. */
    readonly awaitingApproval: (repo: RepoName, sha: string) => Effect.Effect<boolean, GitHubError>;
    /** Whether PR `number` changes a file under `dir`. */
    readonly changesUnder: (
      repo: RepoName,
      number: PrNumber,
      dir: string,
    ) => Effect.Effect<boolean, GitHubReadError>;
    /**
     * What the branch's rulesets and classic protection ask of a merge into it. A branch without
     * rules, or rulesets GitHub will not show (404, 403), reads as `defaultBranchRules`'s.
     */
    readonly branchRules: (
      repo: RepoName,
      branch: string,
    ) => Effect.Effect<BranchRules, GitHubError>;
    /**
     * The checks on `sha`: of check runs, the latest of each name in each check suite, and commit
     * statuses. The workflow runs are read only when a GitHub Actions check run is on it.
     */
    readonly checks: (repo: RepoName, sha: string) => Effect.Effect<Checks, GitHubError>;
    /**
     * Whether a workflow run on `sha` has yet to finish: queued, waiting for an approval, or
     * running.
     */
    readonly workflowsRunning: (repo: RepoName, sha: string) => Effect.Effect<boolean, GitHubError>;
    /** Every check run and workflow run on `sha`, older attempts included. */
    readonly checkListing: (
      repo: RepoName,
      sha: string,
    ) => Effect.Effect<CheckListing, GitHubError>;
    /** How many of its fix budget the PR has used, from its commits' messages. */
    readonly fixesUsed: (
      repo: RepoName,
      number: PrNumber,
    ) => Effect.Effect<number, GitHubReadError>;
    /** What GitHub shows of why the checks `names` failed on `sha`. */
    readonly checkFailures: (
      repo: RepoName,
      sha: string,
      names: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<CheckFailure>, GitHubError>;
    /**
     * The jobs of the workflow run `runId` named in `names` that failed on its latest attempt,
     * each with its page and why GitHub Actions ended it.
     */
    readonly failedJobs: (
      repo: RepoName,
      runId: number,
      names: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<FailedJob>, GitHubError>;
    /**
     * Runs the failed jobs of the workflow run `runId`, one of `sha`'s, again. Needs the App's
     * `actions: write`; without it, fails saying whose to grant it.
     */
    readonly rerunFailedJobs: (
      repo: RepoName,
      sha: string,
      runId: number,
    ) => Effect.Effect<void, GitHubError>;
    /**
     * Merges PR `number` at `sha` with `method` (`squash`, `rebase` or `merge`) and waits for the
     * result. For a stacked PR, merges every layer up to it, or none. GitHub's refusal is a
     * `rejected` outcome, not an error; a merge that went through though GitHub said otherwise
     * is `merged`.
     */
    readonly merge: (
      repo: RepoName,
      number: PrNumber,
      sha: string,
      method: string,
    ) => Effect.Effect<MergeOutcome, GitHubError>;
    /** The merge commit of the PR, if it merged at `head`. */
    readonly mergedAs: (
      repo: RepoName,
      number: PrNumber,
      head: string,
    ) => Effect.Effect<Option.Option<string>, GitHubReadError>;
    readonly createBranch: (
      repo: RepoName,
      branch: string,
      sha: string,
    ) => Effect.Effect<void, GitHubError>;
    /** Deletes `branch`, if it is there: one already gone succeeds. GitHub closes the PRs it heads. */
    readonly deleteBranch: (repo: RepoName, branch: string) => Effect.Effect<void, GitHubError>;
    /**
     * Moves `branch` forward to `sha`, which it leads to: a push, so a PR it heads runs its
     * workflows again.
     */
    readonly fastForwardBranch: (
      repo: RepoName,
      branch: string,
      sha: string,
    ) => Effect.Effect<void, GitHubError>;
    /**
     * Merges `head` into `branch` on GitHub, with a merge commit and `message`. `None` when they
     * conflict, or when `branch` already has `head`.
     */
    readonly mergeIntoBranch: (
      repo: RepoName,
      branch: string,
      head: string,
      message: string,
    ) => Effect.Effect<Option.Option<BranchMerge>, GitHubError>;
    /** Opens a draft PR from `head`, in the same repo, into `base`. */
    readonly openDraftPr: (
      repo: RepoName,
      head: string,
      base: string,
      title: string,
      body: string,
    ) => Effect.Effect<PrNumber, GitHubError>;
    /** The tree of commit `sha`. */
    readonly commitTree: (repo: RepoName, sha: string) => Effect.Effect<string, GitHubReadError>;
    /** Creates the label, unless the repo already has it. */
    readonly createLabel: (
      repo: RepoName,
      label: RepoConfig.LabelSpec,
    ) => Effect.Effect<void, GitHubError>;
    readonly addLabel: (
      repo: RepoName,
      number: PrNumber,
      label: string,
    ) => Effect.Effect<void, GitHubError>;
    /** Removes the label from the PR: one the PR does not have succeeds. */
    readonly removeLabel: (
      repo: RepoName,
      number: PrNumber,
      label: string,
    ) => Effect.Effect<void, GitHubError>;
    /** Writes the status comment: edits the one MergeLoop posted before, or posts it. */
    readonly stickyComment: (
      repo: RepoName,
      number: PrNumber,
      body: string,
    ) => Effect.Effect<void, GitHubError>;
    /** The messages of every commit on PR `number`, oldest first. */
    readonly commitMessages: (
      repo: RepoName,
      number: PrNumber,
    ) => Effect.Effect<ReadonlyArray<string>, GitHubReadError>;
    /** The PR's description as GitHub has it now, never from a cache. */
    readonly prBody: (repo: RepoName, number: PrNumber) => Effect.Effect<string, GitHubReadError>;
    /**
     * How many of the PR's review threads are unresolved as GitHub has them now, never from a
     * cache.
     */
    readonly unresolvedThreads: (
      repo: RepoName,
      number: PrNumber,
    ) => Effect.Effect<number, GitHubReadError>;
    readonly setBody: (
      repo: RepoName,
      number: PrNumber,
      body: string,
    ) => Effect.Effect<void, GitHubError>;
    /**
     * Dismisses each request for changes on the PR whose body holds one of `marks`: MergeLoop's
     * own, once what it sent back no longer holds. How many it dismissed.
     */
    readonly dismissReviewsMarked: (
      repo: RepoName,
      number: PrNumber,
      marks: ReadonlyArray<string>,
      message: string,
    ) => Effect.Effect<number, GitHubError>;
    /** Approves the PR at `head` as the App, with `body`. */
    readonly approve: (
      repo: RepoName,
      number: PrNumber,
      head: string,
      body: string,
    ) => Effect.Effect<void, GitHubError>;
  }
>()("@mergeloop/github/GitHub") {}
