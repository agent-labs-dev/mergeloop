// A PR and a repo as the queue reads them, and what a merge returns. Ported from
// `crates/github/src/repo.rs`, without its HTTP calls and GraphQL parsing. All of it passes in
// memory: the read cache keeps GitHub's own JSON of a PR and a repository, not these.
import { type Hold, type Lane, type PrNumber, Str } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as CodeOwners from "./codeOwners.ts";

/** A user or an App as GraphQL names it. */
export interface Actor {
  readonly login: string;
  readonly avatarUrl: string;
  /** `User` or `Bot`. A requested reviewer comes without it, as `""`, and is always a user. */
  readonly typename: string;
}

/** Rust's `From<Actor> for Person`. */
export const person = (a: Actor): Lane.Person => ({
  login: a.login,
  avatarUrl: a.avatarUrl,
  bot: a.typename === "Bot",
});

/** A reviewer's latest approval or change request. */
export interface ReviewNode {
  /** `APPROVED` or `CHANGES_REQUESTED`. */
  readonly state: string;
  /** `None` for a deleted account. */
  readonly author: Option.Option<Actor>;
  /** Whoever read the PR wrote it: read as the App, MergeLoop's own review. */
  readonly viewerDidAuthor: boolean;
}

/** A person's standing review of a PR: their latest that approves or asks for changes. */
export interface StandingReview {
  readonly login: string;
  /** `APPROVED` or `CHANGES_REQUESTED`. */
  readonly state: string;
  /** The commit it is of; none where GitHub said none. */
  readonly commit: Option.Option<string>;
}

/**
 * What the dashboard shows of a PR, as GraphQL returns it. The queue reads only its approvals,
 * for the code owners.
 */
export interface PrDetails {
  readonly url: string;
  readonly createdAt: string;
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
  readonly author: Option.Option<Actor>;
  readonly latestOpinionatedReviews: ReadonlyArray<ReviewNode>;
  /**
   * Each writer's latest review that approves or asks for changes, the last 20, with its commit
   * (`STANDING_REVIEWS`): empty where the read did not ask, as every read but the single PR's.
   */
  readonly standingReviews: ReadonlyArray<StandingReview>;
  /**
   * The users asked to review. The Rust keeps GraphQL's nodes and drops a team, which comes back
   * as `{}`, when it reads them; here they are dropped before.
   */
  readonly requestedReviewers: ReadonlyArray<Actor>;
  /** The last commit's `statusCheckRollup.state`; the Rust keeps the whole `commits` node. */
  readonly checks: Option.Option<string>;
}

/** Rust's `PrDetails::default()`. */
export const emptyPrDetails: PrDetails = {
  url: "",
  createdAt: "",
  additions: 0,
  deletions: 0,
  changedFiles: 0,
  author: Option.none(),
  latestOpinionatedReviews: [],
  standingReviews: [],
  requestedReviewers: [],
  checks: Option.none(),
};

export interface RepoOwner {
  /** `User` or `Organization`. GraphQL's `__typename`. */
  readonly kind: string;
}

export interface HeadRepository {
  /** `owner/name`. */
  readonly nameWithOwner: string;
  readonly owner: RepoOwner;
}

export interface StackRef {
  readonly number: PrNumber;
  /** The branch the whole stack merges into. A layer's own base is the layer below it. */
  readonly baseRefName: string;
}

/**
 * A label put on or taken off a PR, as its timeline shows it: GraphQL's `timelineItems(last: 20,
 * itemTypes: [LABELED_EVENT, UNLABELED_EVENT])`, read with the PR itself, its `createdAt` in
 * milliseconds since the epoch (GitHub's are to the second). `unreadable`: an item the read could
 * not take for an event of a named label at a time (a null item, one with no label, of another
 * kind); it keeps its place, and says nothing of which label it was or when.
 *
 * `id`: the event's node id, by which a write of the queue's claims the event its own write made;
 * none when the answer gave none. Where an event falls in the PR's history is `labelEventCount`'s.
 * `byApp`: made by this App's installation, as its `actor` says; absent, someone else's.
 */
export type LabelEvent =
  | {
      readonly kind: "labeled" | "unlabeled";
      readonly label: string;
      readonly at: number;
      readonly id?: string;
      readonly byApp?: true;
    }
  | { readonly kind: "unreadable"; readonly id?: string };

/** A PR's last label events, oldest first, and how many it has in all, as one read gives them. */
export type LabelHistory = Pick<PullRequest, "labelEvents" | "labelEventCount">;

export interface PullRequest {
  readonly number: PrNumber;
  /** `OPEN`, `CLOSED` or `MERGED`. */
  readonly state: string;
  readonly title: string;
  readonly body: string;
  readonly isDraft: boolean;
  readonly isCrossRepository: boolean;
  /** `APPROVED`, `REVIEW_REQUIRED`, `CHANGES_REQUESTED`, or `None` when no review is required. */
  readonly reviewDecision: Option.Option<string>;
  readonly baseRefName: string;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly labels: ReadonlyArray<string>;
  /** The last label events on its timeline, oldest first: what says who labeled it when. */
  readonly labelEvents: ReadonlyArray<LabelEvent>;
  /**
   * How many label events the PR has in all, as the same read counts them: the `i`-th of
   * `labelEvents` is the PR's `labelEventCount - labelEvents.length + i`-th. None when the
   * answer gave no count.
   */
  readonly labelEventCount?: number;
  /**
   * Labels a write of the queue's puts on that GitHub does not show on the PR yet. Never set by a
   * read of GitHub, and never in `labels`: only the queue's label view sets it, so a step can tell
   * a label on its way from one a person took off.
   */
  readonly adding?: ReadonlyArray<string>;
  /**
   * The labels GitHub's own read showed, under the queue's label view: what admits a PR, starts
   * its job and merges it. Absent on a read of GitHub itself, whose `labels` are GitHub's.
   */
  readonly onGitHub?: ReadonlyArray<string>;
  /**
   * The changed files, up to 100: what the trunk's code owners are checked against. Empty when
   * the query did not ask.
   */
  readonly files: ReadonlyArray<string>;
  /** Whether a code owner must still approve, which `reviewDecision` can leave out. */
  readonly awaitsCodeOwner: boolean;
  /** The fixes its last commits show it used. */
  readonly fixCommits: number;
  /** GitHub says it conflicts with its base. False while GitHub has yet to work that out. */
  readonly conflicting: boolean;
  /** The stack the PR is a layer of. `None` outside a stack. */
  readonly stack: Option.Option<StackRef>;
  /** Whether the author lets maintainers, and so the App, push to a fork's branch. */
  readonly maintainerCanModify: boolean;
  /** The repo the head branch is in: a fork's, for a PR from one. `None` once it is deleted. */
  readonly headRepository: Option.Option<HeadRepository>;
  /** How many of its review threads are unresolved, of the first 100. 0 when the query did not ask. */
  readonly unresolvedThreads: number;
  /** Whoever read the PR opened it: read as the App, a PR MergeLoop opened. */
  readonly viewerDidAuthor: boolean;
  readonly details: PrDetails;
}

export const isOpen = (pr: PullRequest): boolean => pr.state === "OPEN";

export const hasLabel = (pr: PullRequest, label: string): boolean => pr.labels.includes(label);

/** The branch the PR merges into: its base, or a stacked layer's, the stack's. */
export const mergesInto = (pr: PullRequest): string =>
  Option.match(pr.stack, { onNone: () => pr.baseRefName, onSome: (s) => s.baseRefName });

/**
 * The PR, noting whether the default branch's code owners, if its rules require their review,
 * must still approve. Only a PR into the default branch: another branch has rules of its own.
 */
export const checkCodeOwners = (
  pr: PullRequest,
  owners: Option.Option<CodeOwners.CodeOwners>,
): PullRequest => {
  const approvers = pr.details.latestOpinionatedReviews
    .filter((r) => r.state === "APPROVED")
    .flatMap((r) => (Option.isSome(r.author) ? [r.author.value.login] : []));
  const author = Option.getOrUndefined(Option.map(pr.details.author, (a) => a.login));
  const awaitsCodeOwner = Option.match(
    Option.filter(owners, (o) => o.branch === mergesInto(pr)),
    {
      onNone: () => false,
      onSome: (o) => CodeOwners.awaitsReview(o, pr.files, approvers, author),
    },
  );
  return { ...pr, awaitsCodeOwner };
};

/** `reviewDecision`, with the code owners' review it leaves out. */
export const reviewDecision = (pr: PullRequest): Option.Option<string> =>
  Option.isNone(pr.reviewDecision) && pr.awaitsCodeOwner
    ? Option.some("REVIEW_REQUIRED")
    : pr.reviewDecision;

/** Whether GitHub waits for an approval before it merges: a branch rule's, or a code owner's. */
export const awaitsApproval = (pr: PullRequest): boolean =>
  Option.contains(reviewDecision(pr), "REVIEW_REQUIRED");

/** How many files it changes against its base. */
export const changedFiles = (pr: PullRequest): number => pr.details.changedFiles;

/** Whether `login` opened the PR. GitHub's logins ignore case. */
export const authoredBy = (pr: PullRequest, login: string): boolean =>
  Option.exists(pr.details.author, (a) => Str.eqIgnoreAsciiCase(a.login, login));

/** Whether, read as the App, MergeLoop's own review asks for changes. */
export const changesRequestedByViewer = (pr: PullRequest): boolean =>
  pr.details.latestOpinionatedReviews.some(
    (r) => r.state === "CHANGES_REQUESTED" && r.viewerDidAuthor,
  );

/**
 * Whether, read as the App, MergeLoop's own review approves the PR: its approval, which GitHub
 * has not dismissed on a push.
 */
export const approvedByViewer = (pr: PullRequest): boolean =>
  pr.details.latestOpinionatedReviews.some((r) => r.state === "APPROVED" && r.viewerDidAuthor);

/**
 * Why GitHub would not merge this PR yet, if it would not. Changes only MergeLoop's own review
 * asks for are its review gate's to hold for, which dismisses them once it passes.
 */
export const holdReason = (pr: PullRequest): Option.Option<Hold.Hold> => {
  if (pr.isDraft) return Option.some({ kind: "draft" });
  const onlyOurs =
    changesRequestedByViewer(pr) &&
    pr.details.latestOpinionatedReviews.every(
      (r) => r.state !== "CHANGES_REQUESTED" || r.viewerDidAuthor,
    );
  const decision = Option.getOrUndefined(reviewDecision(pr));
  if (decision === "REVIEW_REQUIRED") return Option.some({ kind: "review_required" });
  if (decision === "CHANGES_REQUESTED" && !onlyOurs) {
    return Option.some({ kind: "changes_requested" });
  }
  return Option.none();
};

/** What the dashboard shows of the PR. Its fix budget and stack are the queue's to fill in. */
export const summary = (pr: PullRequest): Lane.PrSummary => {
  const d = pr.details;
  return {
    title: pr.title,
    url: d.url,
    author: Option.map(d.author, person),
    createdAt: d.createdAt,
    headRef: pr.headRefName,
    fork: pr.isCrossRepository,
    additions: d.additions,
    deletions: d.deletions,
    changedFiles: d.changedFiles,
    reviewDecision: reviewDecision(pr),
    reviews: d.latestOpinionatedReviews.flatMap((r) =>
      Option.isSome(r.author) ? [{ reviewer: person(r.author.value), state: r.state }] : [],
    ),
    requested: d.requestedReviewers.map(person),
    fixes: pr.fixCommits,
    fixBudget: 0,
    checks: d.checks,
    stack: [],
  };
};

export interface RepoSnapshot {
  /** GraphQL node ID, for `updateRefs`. */
  readonly id: string;
  readonly defaultBranch: string;
  readonly trunkSha: string;
  /** Private, or internal: not open to everyone. */
  readonly private: boolean;
  /**
   * `squash`, `merge` or `rebase`: the repo's default for this App, which GitHub says whether or
   * not the repo allows it.
   */
  readonly mergeMethod: string;
  /** Of `squash`, `rebase` and `merge`, those the repo's settings allow. */
  readonly mergeMethods: ReadonlyArray<string>;
  /** Open PRs with the trigger label, oldest first: by `createdAt` as text, then by number. */
  readonly labeled: ReadonlyArray<PullRequest>;
  /**
   * Open PRs with the failed label, eligible for a later author retry, in the order of the PR
   * nodes (`SnapshotParts.prs`: by number), not by age. A PR with both labels is in both lists.
   */
  readonly failed: ReadonlyArray<PullRequest>;
  /** Queue labels the repo does not have yet, of trigger, priority and failed, in that order. */
  readonly missingLabels: ReadonlyArray<string>;
  /**
   * PRs whose read a reader of the snapshot cannot use this time (their label history does not add
   * up): nothing is decided of them, and they are read again next time. GitHub's own snapshot
   * names none.
   */
  readonly unread?: ReadonlyArray<PrNumber>;
}

/**
 * A snapshot as GraphQL returns it, before it is read: what the read cache keeps between reads,
 * as GitHub's own JSON. Reading it into a `RepoSnapshot` is the HTTP client's.
 */
export interface SnapshotParts {
  /** The repository, without its PRs. */
  readonly repository: unknown;
  /**
   * The open PRs with the trigger label and those with the failed label, each once, by number.
   * The snapshot keeps those open and labeled.
   */
  readonly prs: ReadonlyArray<unknown>;
}

/** A merge commit that GitHub made on a branch. */
export interface BranchMerge {
  readonly sha: string;
  readonly tree: string;
}

/**
 * What GitHub answered a merge. A refusal is an answer, not a failure: the queue ejects on it,
 * or tries again.
 */
/** What REST's pull says of a PR's merge: GitHub's own `merged`, and the head it shows. */
export interface MergeState {
  readonly merged: boolean;
  readonly head: string;
}

export type MergeOutcome =
  /** Merged, as `sha` on the base. */
  | { readonly kind: "merged"; readonly sha: string }
  /** GitHub's reason, without its full stop. */
  | { readonly kind: "rejected"; readonly reason: string }
  /**
   * GitHub's asynchronous merge has yet to finish: ask `GitHub.mergeStatus` with `uuid` later.
   * The Rust polls it every 2 seconds inside the call instead, which here would hold a request
   * open for as long as GitHub takes.
   */
  | { readonly kind: "pending"; readonly uuid: string };
