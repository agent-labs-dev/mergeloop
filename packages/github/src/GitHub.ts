// What the queue needs from GitHub, apart from the rebase job: the `GitHub` trait of
// `crates/mergepatrol/src/github.rs`, method for method, but for `merge`, split in two, and
// `rerunFailedJobs`, which answers a refusal as a value. The HTTP client implements it in
// production, through the read cache; a fake in the loop's tests. Every method fails with
// `GitHubError`: rate limited, not found, or failed.
//
// Each read says how many HTTP requests it makes, each a subrequest a Worker is charged for. On
// top of that count: a request retried on a 5xx, a network failure or a timeout goes out up to 5
// times; one answered 401 goes once more with a fresh token, whose mint is one more (and its
// retries); a redirect is one more per hop. `countRequests` measures a call, and caps it.
//
// A write is retried only when repeating it is harmless, and says so; one that creates something
// is sent once, and a 5xx or a lost reply fails it, saying GitHub may have done it. The Rust
// retried every request, a POST that had gone through too.
import type { CheckFailure, PrNumber, RepoConfig, RepoName } from "@mergeloop/core";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type { BranchRules, CheckListing, Checks, FailedJob, RerunOutcome } from "./checks.ts";
import type { GitHubError } from "./errors.ts";
import type {
  BranchMerge,
  LabelHistory,
  MergeOutcome,
  MergeState,
  PullRequest,
  RepoSnapshot,
} from "./pullRequest.ts";

/** A commit as Git has it. */
export interface Commit {
  readonly tree: string;
  /** In order: the first is the one it was made on. */
  readonly parents: ReadonlyArray<string>;
  readonly message: string;
}

export class GitHub extends Context.Service<
  GitHub,
  {
    /** The GitHub App installation every call acts as. */
    readonly installationId: number;
    /**
     * The repo's config file on its default branch: where it is, and its text, `None` for none.
     *
     * Requests: 1.
     */
    readonly configFile: (repo: RepoName) => Effect.Effect<RepoConfig.ConfigText, GitHubError>;
    /**
     * The repo, its default branch, and its open PRs that carry `labels.trigger` or
     * `labels.failed`.
     *
     * Requests: 2 to 200: a page per 25 PRs of each label, at most 100 pages each.
     */
    readonly snapshot: (
      repo: RepoName,
      labels: RepoConfig.Labels,
    ) => Effect.Effect<RepoSnapshot, GitHubError>;
    /**
     * A PR, queued or not, its code owners checked against the trunk's.
     *
     * Requests: 1.
     */
    readonly pullRequest: (
      repo: RepoName,
      number: PrNumber,
    ) => Effect.Effect<PullRequest, GitHubError>;
    /**
     * PR `number`'s last `last` label events, at most `LABEL_HISTORY_MOST`, and how many it has in
     * all: a longer look back than `pullRequest`'s, for a write whose baseline its window passed.
     *
     * Requests: 1.
     */
    readonly labelHistory: (
      repo: RepoName,
      number: PrNumber,
      last: number,
    ) => Effect.Effect<LabelHistory, GitHubError>;
    /**
     * The open PRs of a stack, bottom to top. Every layer that is not open is left out: merged,
     * and closed without merging too.
     *
     * Requests: 1.
     */
    readonly stackLayers: (
      repo: RepoName,
      stack: PrNumber,
    ) => Effect.Effect<ReadonlyArray<PrNumber>, GitHubError>;
    /**
     * The commit `branch` points at. For a client: GitHub's `/git/ref/heads/{branch}` answers a
     * missing `branch` with 200 and an array of the refs it prefixes when `branch/sub` exists;
     * that is not found.
     *
     * Requests: 1.
     */
    readonly branchSha: (repo: RepoName, branch: string) => Effect.Effect<string, GitHubError>;
    /**
     * A PR's head, from its pull ref: where a fork PR's head shows in the repo.
     *
     * Requests: 1.
     */
    readonly pullHead: (repo: RepoName, number: PrNumber) => Effect.Effect<string, GitHubError>;
    /**
     * Whether `head` needs a rebase onto `base`: it lacks commits of `base`.
     *
     * Requests: 1.
     */
    readonly behind: (
      repo: RepoName,
      base: string,
      head: string,
    ) => Effect.Effect<boolean, GitHubError>;
    /**
     * What `head` changes since it left `base`, as an id a restack keeps. `None` when GitHub does
     * not show the whole diff.
     *
     * Requests: 1.
     */
    readonly diffId: (
      repo: RepoName,
      base: string,
      head: string,
    ) => Effect.Effect<Option.Option<string>, GitHubError>;
    /**
     * The commits `head` has since it left `base`, oldest first. `None` when they are not one
     * line of commits, or GitHub may list only some.
     *
     * Requests: 1.
     */
    readonly commits: (
      repo: RepoName,
      base: string,
      head: string,
    ) => Effect.Effect<Option.Option<ReadonlyArray<string>>, GitHubError>;
    /**
     * Whether workflow runs on `sha` wait for a maintainer's approval.
     *
     * Requests: 1.
     */
    readonly awaitingApproval: (repo: RepoName, sha: string) => Effect.Effect<boolean, GitHubError>;
    /**
     * Whether PR `number` changes a file that one of `patterns` matches, under its old or new
     * name.
     *
     * Requests: 1 to 30: a page per 100 files. GitHub lists no more than 3000, so a PR that fills
     * the 30th page, none of them matching, answers `ifCut`.
     */
    readonly changesMatching: (
      repo: RepoName,
      number: PrNumber,
      patterns: ReadonlyArray<string>,
      ifCut: boolean,
    ) => Effect.Effect<boolean, GitHubError>;
    /**
     * What the branch's rulesets and classic protection ask of a merge into it, from
     * `defaultBranchRules` on:
     * - Rulesets (`/rules/branches/{branch}`): `required_status_checks` adds its contexts, and
     *   strictness if it asks; `pull_request` keeps only its allowed merge methods;
     *   `required_linear_history` drops `merge`. A 404 or 403 reads as no rulesets.
     * - Classic protection (`/branches/{branch}/protection/required_status_checks`): adds its
     *   contexts, and strictness if it asks. A 404 adds nothing. A 403, which the App gets
     *   without `administration: read`, makes the branch strict: MergeLoop cannot tell whether
     *   it is, and a batch would be refused on a strict one.
     * - `checks` comes sorted in code point order, without repeats.
     *
     * Requests: 2.
     */
    readonly branchRules: (
      repo: RepoName,
      branch: string,
    ) => Effect.Effect<BranchRules, GitHubError>;
    /**
     * The checks on `sha`, one entry per name:
     * - Of check runs, the latest of each name decides it, across check suites and workflows,
     *   as GitHub's required status checks read them.
     * - A completed run that did not pass reads as pending while a run of its workflow on `sha`
     *   has yet to finish: it may run the job again, or have replaced it.
     * - A commit status overwrites the check run of its name, and leaves `skipped` and `reruns`
     *   as the check run set them.
     * - The workflow runs are read only when a GitHub Actions check run is on `sha`.
     *
     * Requests: 2 to 150: a page per 100 check runs, workflow runs (read only when an Actions run
     * is there) and statuses, at most 50 pages of each.
     */
    readonly checks: (repo: RepoName, sha: string) => Effect.Effect<Checks, GitHubError>;
    /**
     * Whether a workflow run on `sha` has yet to finish: queued, waiting for an approval, or
     * running.
     *
     * Requests: 1 to 50: a page per 100 workflow runs.
     */
    readonly workflowsRunning: (repo: RepoName, sha: string) => Effect.Effect<boolean, GitHubError>;
    /**
     * Every check run and workflow run on `sha`, older attempts included.
     *
     * Requests: 2 to 100: a page per 100 check runs and per 100 workflow runs.
     */
    readonly checkListing: (
      repo: RepoName,
      sha: string,
    ) => Effect.Effect<CheckListing, GitHubError>;
    /**
     * How many of its fix budget the PR has used, from its commits' messages.
     *
     * Requests: 1 to 100: a page per 100 commits.
     */
    readonly fixesUsed: (repo: RepoName, number: PrNumber) => Effect.Effect<number, GitHubError>;
    /**
     * What GitHub shows of why the checks `names` failed on `sha`: one failure per name, in
     * the order of `names`, then up to 5 other failed GitHub Actions jobs of the same check
     * suites, as the jobs a gate job needs. A check run's details win over a commit status of
     * the same name; a name GitHub shows nothing of says so. A log GitHub will not give, as on a
     * 403 without `actions: read` or any other non-2xx, leaves the log out, and is no failure.
     *
     * Requests: the pages of `checks`, then, for each named check run and each of the up to 5 other
     * jobs, 1 for its annotations if it has any, and for an Actions job 2 for its log and the log's
     * redirect: at most 150 + 3 x (names + 5).
     */
    readonly checkFailures: (
      repo: RepoName,
      sha: string,
      names: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<CheckFailure>, GitHubError>;
    /**
     * The jobs of the workflow run `runId` named in `names` that failed on its latest attempt,
     * each with its page and why GitHub Actions ended it.
     *
     * Requests: 1 to 50: a page per 100 jobs.
     */
    readonly failedJobs: (
      repo: RepoName,
      runId: number,
      names: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<FailedJob>, GitHubError>;
    /**
     * Runs the failed jobs of the workflow run `runId`, one of `sha`'s, again.
     * - 2xx: `started`.
     * - 403: `refused`, saying why: without `actions: write`, whose to grant it; else GitHub's
     *   answer, as for a run still going or too old.
     * - 404, 409, 422, the refusals that last for the run: `refused`, with GitHub's answer.
     * - Any other status, as a 401 after its resend or a 408, a rate limit, a 5xx, a network
     *   failure, or a spent budget: an error, for the caller to try again. A failure to read why
     *   GitHub refused goes in the reason, unless it is a rate limit or a spent budget.
     *
     * Differs on purpose: the Rust fails with one error for all of these, and the loop takes any
     * as a refusal, so a transient failure stopped the commit's reruns for good.
     *
     * Requests: 1, and 2 more on a 403, read as the App.
     * Sent once: a repeat of a rerun that started would find the run going and be refused. A
     * caller repeating it after a lost reply first checks whether a rerun of `runId` is under
     * way (`checkListing`), and sends it again only if none is.
     */
    readonly rerunFailedJobs: (
      repo: RepoName,
      sha: string,
      runId: number,
    ) => Effect.Effect<RerunOutcome, GitHubError>;
    /**
     * Asks GitHub's asynchronous merge API to merge PR `number` at `sha` with `method`
     * (`squash`, `rebase` or `merge`); for a stacked PR, every layer up to it, or none. One
     * request, never a wait:
     * - 400, 405, 422: `rejected`, with GitHub's reason.
     * - 200, 202, 409, by the result's `status`: `merged`; `failed`: `rejected`, with its
     *   reason; `enqueued`: `rejected`, "the PR is in GitHub's merge queue"; `pending`:
     *   `pending`, with its uuid, for `mergeStatus` (none is a failure); anything else, a
     *   failure.
     * - `merged` guarantees the PR shows it merged at head `sha`, and gives the PR's merge
     *   commit. GitHub's own `merged`, whatever the status, is never taken on its word, as a 200
     *   or a 409 may answer of an earlier merge of another head: the PR confirms it, and a
     *   `merged` it does not confirm is a failure.
     * - Before it answers `rejected` or fails, it reads the PR too: merged at `sha` anyway, as
     *   after a reply lost in a 502, is `merged`. Merged at `sha` before GitHub has its merge
     *   commit is a failure, for the caller to try again: never `rejected`. A rate limit or a
     *   spent budget is passed on unread.
     *
     * Differs on purpose: the Rust polls a pending merge every 2 seconds inside the call, and
     * took the PR's merge commit, without checking its head, for a merge without a sha.
     *
     * Requests: 2, the merge and the PR, but for `pending`, 1.
     * Retried, a PUT: a repeat of a merge that went through is answered as one that cannot,
     * and the check reads it as merged.
     */
    readonly merge: (
      repo: RepoName,
      number: PrNumber,
      sha: string,
      method: string,
    ) => Effect.Effect<MergeOutcome, GitHubError>;
    /**
     * Asks once how the merge `merge` left `pending` with `uuid` went: the same outcomes, by the
     * same result's `status`, settled by the PR the same way, with the same guarantee: the uuid
     * may be of another head's merge, as a 409 hands out, so its `merged` is confirmed too.
     *
     * Requests: 2, the poll and the PR, but for `pending`, 1.
     * Retried: a read.
     */
    readonly mergeStatus: (
      repo: RepoName,
      number: PrNumber,
      sha: string,
      uuid: string,
    ) => Effect.Effect<MergeOutcome, GitHubError>;
    /**
     * The merge commit of the PR, if it merged at `head`.
     *
     * Requests: 1.
     */
    readonly mergedAs: (
      repo: RepoName,
      number: PrNumber,
      head: string,
    ) => Effect.Effect<Option.Option<string>, GitHubError>;
    /**
     * Whether the PR merged, as REST's pull says it: GitHub's `merged`, the one authority on a
     * merge, with the head the pull shows. Never asked of a head: which head merged is the
     * answer's to say, not a condition of it.
     *
     * Requests: 1.
     * Retried: a read.
     */
    readonly mergeState: (
      repo: RepoName,
      number: PrNumber,
    ) => Effect.Effect<MergeState, GitHubError>;
    /**
     * Creates `branch` at `sha`.
     *
     * Requests: 1, or 2 when the branch exists.
     * Sent once, and a repeat after a lost reply is whole: GitHub refuses it, the ref existing
     * (422), and the branch is read; at `sha` it succeeds, anywhere else the refusal fails it.
     */
    readonly createBranch: (
      repo: RepoName,
      branch: string,
      sha: string,
    ) => Effect.Effect<void, GitHubError>;
    /**
     * Deletes `branch`, if it is there: one already gone (404, 422) succeeds. GitHub closes the
     * PRs it heads.
     *
     * Requests: 1.
     * Retried: deleting it again is the success of one already gone.
     */
    readonly deleteBranch: (repo: RepoName, branch: string) => Effect.Effect<void, GitHubError>;
    /**
     * Moves `branch` forward to `sha`, which it leads to: a push, so a PR it heads runs its
     * workflows again.
     *
     * Requests: 1.
     * Retried: moving it to where it is succeeds.
     */
    readonly fastForwardBranch: (
      repo: RepoName,
      branch: string,
      sha: string,
    ) => Effect.Effect<void, GitHubError>;
    /**
     * Merges `head` into `branch` on GitHub, with a merge commit and `message`. `None` when they
     * conflict, or when `branch` already has `head`.
     *
     * Requests: 1.
     * Sent once: a repeat of one that went through answers 204, `None`, which reads the same as a
     * conflict, and the merge made is lost. A caller repeating it after a lost reply first reads
     * `branch`'s head (`branchSha`): if it moved, and has `head`, the merge went through.
     */
    readonly mergeIntoBranch: (
      repo: RepoName,
      branch: string,
      head: string,
      message: string,
    ) => Effect.Effect<Option.Option<BranchMerge>, GitHubError>;
    /**
     * Opens a draft PR from `head`, in the same repo, into `base`.
     *
     * Requests: 1; when one is open already, 1 for it, and the bot's login, 1, once.
     * Sent once, and a repeat after a lost reply is whole: GitHub refuses a second PR of the same
     * head and base (422, "A pull request already exists"), and the open one is the answer if it
     * is the one this would have opened: by this App's bot, a draft, with `title`. Anything else,
     * as a person's PR from that branch, fails the call.
     */
    readonly openDraftPr: (
      repo: RepoName,
      head: string,
      base: string,
      title: string,
      body: string,
    ) => Effect.Effect<PrNumber, GitHubError>;
    /**
     * The tree of commit `sha`.
     *
     * Requests: 1.
     */
    readonly commitTree: (repo: RepoName, sha: string) => Effect.Effect<string, GitHubError>;
    /**
     * Commit `sha` as Git has it: its tree, its parents in order, and its message. A commit is
     * immutable, so this never lags a push.
     *
     * Requests: 1.
     */
    readonly commit: (repo: RepoName, sha: string) => Effect.Effect<Commit, GitHubError>;
    /**
     * Creates the label, unless the repo already has it (422, `already_exists`).
     *
     * Requests: 1.
     * Retried: a repeat is answered `already_exists`, which succeeds.
     */
    readonly createLabel: (
      repo: RepoName,
      label: RepoConfig.LabelSpec,
    ) => Effect.Effect<void, GitHubError>;
    /**
     * Requests: 1.
     * Retried: GitHub adds to the PR's set of labels. A label the PR has stays, and
     * succeeds. A caller repeating it later, after a lost reply, puts back a label a person took
     * off in between: it reads the labels first.
     */
    readonly addLabel: (
      repo: RepoName,
      number: PrNumber,
      label: string,
    ) => Effect.Effect<void, GitHubError>;
    /**
     * Removes the label from the PR: one the PR does not have (404) succeeds.
     *
     * Requests: 1.
     * Retried: removing it again is that 404. A caller repeating it later, after a lost reply,
     * takes off a label a person put back in between: it reads the labels first.
     */
    readonly removeLabel: (
      repo: RepoName,
      number: PrNumber,
      label: string,
    ) => Effect.Effect<void, GitHubError>;
    /**
     * Writes the status comment and returns its id: edits comment `known`, which the caller kept
     * from before, while it is MergeLoop's (a bot's, starting with the marker, on this PR) and
     * still there; else the one MergeLoop posted before, found by its marker at the start of a
     * bot's comment, oldest first; else posts it. A failure other than 404 reading or editing
     * `known` fails the call.
     *
     * Requests: 2 with a `known` comment there. Without `known`: 1 to 50 pages of comments, and 1
     * to edit or post, at most 51. With a `known` gone: its read, and the edit's 404 if it went
     * between the read and the edit, then as without: at most 53.
     * Edits retried, as setting a body twice sets it once; posting sent once, as a repeat would
     * post a second comment. The caller stores the returned id at once, and passes it as
     * `known`: one window remains, a post whose reply was lost, then a repeat whose listing does
     * not show it yet, which posts a second.
     */
    readonly stickyComment: (
      repo: RepoName,
      number: PrNumber,
      body: string,
      known: Option.Option<number>,
    ) => Effect.Effect<number, GitHubError>;
    /**
     * The messages of every commit on PR `number`, oldest first.
     *
     * Requests: 1 to 100: a page per 100 commits.
     */
    readonly commitMessages: (
      repo: RepoName,
      number: PrNumber,
    ) => Effect.Effect<ReadonlyArray<string>, GitHubError>;
    /**
     * The PR's description as GitHub has it now, never from a cache.
     *
     * Requests: 1.
     */
    readonly prBody: (repo: RepoName, number: PrNumber) => Effect.Effect<string, GitHubError>;
    /**
     * How many of the PR's first 100 review threads are unresolved as GitHub has them now, never
     * from a cache.
     *
     * Requests: 1.
     */
    readonly unresolvedThreads: (
      repo: RepoName,
      number: PrNumber,
    ) => Effect.Effect<number, GitHubError>;
    /**
     * Sets the PR's description to `body`, exactly: what it keeps of the one before is the
     * caller's.
     *
     * Requests: 1.
     * Retried: setting it twice sets it once. A caller repeating it later, after a lost reply,
     * writes over what the author changed in between: it reads the body again (`prBody`) first.
     */
    readonly setBody: (
      repo: RepoName,
      number: PrNumber,
      body: string,
    ) => Effect.Effect<void, GitHubError>;
    /**
     * Dismisses each request for changes on the PR that MergeLoop made, its author this App's bot
     * (`type` `Bot`, its login matched ignoring ASCII case),
     * whose body holds one of `marks`: MergeLoop's own, once what it sent back no longer holds. A
     * person's review that quotes a mark stays. How many it dismissed.
     *
     * Differs on purpose: the Rust read only the body.
     *
     * Requests: 1 to 50 pages of reviews; the bot's login, 1, once for the layer's life, when a
     * review is a candidate; 1 per review dismissed, and 1 more for one GitHub refuses (422), read
     * again: at most 51 + 2 x the reviews dismissed.
     * Retried, a PUT. A dismissal GitHub refuses because the review is dismissed already, as by a
     * repeat after a lost reply, counts, and the rest are dismissed: a repeat is whole.
     */
    readonly dismissReviewsMarked: (
      repo: RepoName,
      number: PrNumber,
      marks: ReadonlyArray<string>,
      message: string,
    ) => Effect.Effect<number, GitHubError>;
    /**
     * Approves the PR at `head` as the App, with `body`.
     *
     * Requests: 1.
     * Sent once: a repeat would post a second review. A caller repeating it after a lost reply
     * reads the PR first, and skips it if MergeLoop's approval is there
     * (`PullRequest.approvedByViewer`), as the Rust queue does.
     */
    readonly approve: (
      repo: RepoName,
      number: PrNumber,
      head: string,
      body: string,
    ) => Effect.Effect<void, GitHubError>;
  }
>()("@mergeloop/github/GitHub") {}
