// What the review reads, for one repo, over the real services: GitHub's client (`GitHub`,
// `Reviewing`), and what the server knows of the repo and its workspace, handed in as plain
// effects, so this package needs none of the server's. Each read answers its failure as the
// service failed it, never caught and never dropped: a rate limit, or the calls' budget spent,
// stays one (the pass pauses on it), a PR GitHub has not stays not found (the conclusion drops
// the review as stale), and a store's failure stays a store's (the pass tries again). Nothing
// calls these yet.
import {
  mergeRequested,
  type PrNumber,
  type Provider,
  RepoConfig,
  type RepoName,
  Review,
  ReviewSettings,
} from "@mergeloop/core";
import { CodeOwners, type GitHub, PullRequest, type Reviewing } from "@mergeloop/github";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type { PostPull, PostReads } from "./Posting.ts";
import type { PullNow, ThreadRead, Told } from "./Worker.ts";

/** The services, and what the server knows of the repo, its reads are made from. */
export interface ReadsOf {
  readonly repo: RepoName;
  readonly github: Pick<
    GitHub["Service"],
    "pullRequest" | "configFile" | "stackLayers" | "branchSha" | "pullHead"
  >;
  readonly reviewing: Pick<
    Reviewing["Service"],
    "threadsMarked" | "filesChanged" | "codeOwners" | "threadComments" | "ourReviews" | "firstFile"
  >;
  /** Whether the repo is private: its runs are counted as a private repo's. */
  readonly isPrivate: Effect.Effect<boolean, unknown>;
  /** The workspace's defaults for a repo's settings, which its config file is read over. */
  readonly defaults: Effect.Effect<RepoConfig.RepoSettings, unknown>;
  /** The workspace's review settings, where it saved any. */
  readonly workspaceReview: Effect.Effect<Option.Option<ReviewSettings.ReviewSettings>, unknown>;
  /** Whether a lane of the repo's queue holds a place for the PR: alone, or as a stack's layer. */
  readonly inLane: (pr: PrNumber) => Effect.Effect<boolean, unknown>;
  /** Whether the workspace holds a key for `provider`'s models. */
  readonly hasKey: (provider: Provider.Provider) => Effect.Effect<boolean, unknown>;
  /** Whether its credential for `provider`'s models is a plan's login. */
  readonly onPlan: (provider: Provider.Provider) => Effect.Effect<boolean, unknown>;
}

/** A PR's read, as the review needs it now: as the worker and the conclusion read it. */
export const pullNowOf = (pr: PullRequest.PullRequest, isPrivate: boolean): PullNow => ({
  head: pr.headRefOid,
  fork: pr.isCrossRepository,
  base: pr.baseRefName,
  trunk: PullRequest.mergesInto(pr),
  private: isPrivate,
  changedFiles: pr.details.changedFiles,
});

/** The settings the repo's queue runs with: its config file over the defaults, which a file that
 * does not read leaves as they are. */
const settingsOf = (r: ReadsOf) =>
  Effect.gen(function* () {
    const file = yield* r.github.configFile(r.repo);
    const defaults = yield* r.defaults;
    return Result.getOrElse(RepoConfig.configTextSettings(file, defaults), () => defaults);
  });

/** Whether `pr`, or a layer of its stack, carries `label`. */
const labeledForQueue = (r: ReadsOf, pr: PullRequest.PullRequest, label: string) =>
  Effect.gen(function* () {
    if (PullRequest.hasLabel(pr, label)) return true;
    if (Option.isNone(pr.stack)) return false;
    for (const n of yield* r.github.stackLayers(r.repo, pr.stack.value.number))
      if (n !== pr.number && PullRequest.hasLabel(yield* r.github.pullRequest(r.repo, n), label))
        return true;
    return false;
  });

/** The code owners of the files the asks are about, at every place: users, and teams. */
const ownersOf = (
  owners: CodeOwners.CodeOwners,
  findings: ReadonlyArray<Review.Judged>,
): Array<string> =>
  findings
    .filter((f) => f.asked)
    .flatMap((f) => Review.locations(f.finding).map(([file]) => file))
    .flatMap((file) => CodeOwners.owners(owners, file))
    .flatMap((o) => (o.startsWith("@") ? [o.slice(1)] : []));

/** The review's reads of GitHub, for the repo `r` names. */
export const reads = (r: ReadsOf) => {
  /**
   * Each PR's last read, kept for the reads after it: the worker and the conclusion read a PR
   * (`pull`) before whether it is told to merge (`told`) or whom it asks (`asked`), which read its
   * labels, author and reviewers from that same read, as the Rust's did. One not read yet is read.
   */
  const lastRead = new Map<PrNumber, PullRequest.PullRequest>();
  const pullRequest = (n: PrNumber) =>
    Effect.suspend(() => {
      const kept = lastRead.get(n);
      return kept === undefined ? r.github.pullRequest(r.repo, n) : Effect.succeed(kept);
    });

  /** A PR, as GitHub has it now, and the review's view of it. */
  const read = (n: PrNumber) =>
    Effect.gen(function* () {
      const pr = yield* r.github.pullRequest(r.repo, n);
      lastRead.set(n, pr);
      return { pr, now: pullNowOf(pr, yield* r.isPrivate) };
    });

  /** The PR as the worker and the conclusion read it. */
  const pull = (n: PrNumber) => Effect.map(read(n), (x) => x.now);

  /** The PR as the posts read it: and its author, none for one gone. */
  const postPull = (n: PrNumber): Effect.Effect<PostPull, unknown> =>
    Effect.map(read(n), ({ pr, now }) => ({
      ...now,
      author: Option.map(pr.details.author, (a) => a.login),
    }));

  /**
   * Whether the PR is told to merge and, where it is, the repo's settings and the review's bars:
   * the settings first, then whether it is open, labeled through its stack, and in a lane, then
   * the workspace's review settings with the repo's over them. Its labels are those of its last
   * read.
   */
  const told = (n: PrNumber, _now: PullNow): Effect.Effect<Told, unknown> =>
    Effect.gen(function* () {
      const settings = yield* settingsOf(r);
      const pr = yield* pullRequest(n);
      const requested = mergeRequested(
        PullRequest.isOpen(pr),
        yield* labeledForQueue(r, pr, RepoConfig.labels(settings).trigger),
        yield* r.inLane(n),
      );
      if (!requested) return { requested: false } as const;
      const saved = yield* r.workspaceReview;
      const bars = ReviewSettings.withOverrides(
        Option.getOrElse(saved, () => ReviewSettings.DEFAULT_SETTINGS),
        settings.review,
      );
      return { requested: true, settings, bars } as const;
    });

  /** MergeLoop's threads on the PR, as the run's request reads them. */
  const threads = (n: PrNumber): Effect.Effect<ReadonlyArray<ThreadRead>, unknown> =>
    Effect.map(r.reviewing.threadsMarked(r.repo, n, Review.FINDING_MARKS), (all) =>
      all.map((t) => ({
        resolved: t.resolved,
        body: t.body,
        reply: Option.map(t.reply, (x) => ({ body: x.body })),
      })),
    );

  /** Whom a review that asks a human, or failed, asks: the code owners of what it asks about,
   * else the PR's requested reviewers; never its author, nor anyone twice. */
  const asked = (n: PrNumber, _now: PullNow, findings: ReadonlyArray<Review.Judged>) =>
    Effect.gen(function* () {
      const pr = yield* pullRequest(n);
      const owners = yield* r.reviewing.codeOwners(r.repo);
      let logins = Option.match(owners, { onNone: () => [], onSome: (o) => ownersOf(o, findings) });
      if (logins.length === 0) logins = pr.details.requestedReviewers.map((a) => a.login);
      const author = Option.map(pr.details.author, (a) => a.login.toLowerCase());
      const seen = new Set<string>();
      return logins.filter((l) => {
        const k = l.toLowerCase();
        if (Option.contains(author, k) || seen.has(k)) return false;
        seen.add(k);
        return true;
      }) as ReadonlyArray<string>;
    });

  /** The workspace's credential for `provider`'s models: a plan's login first, else a key. */
  const credential = (provider: Provider.Provider) =>
    Effect.gen(function* () {
      if (yield* r.onPlan(provider)) return Option.some({ onPlan: true });
      return (yield* r.hasKey(provider)) ? Option.some({ onPlan: false }) : Option.none();
    });

  return {
    pull,
    postPull,
    told,
    threads,
    asked,
    credential,
    /** A branch's head. */
    headOf: (branch: string) => r.github.branchSha(r.repo, branch),
    /** How many files `head` changes since `base`. */
    filesChanged: (base: string, head: string) => r.reviewing.filesChanged(r.repo, base, head),
    /** What the posts read of GitHub, but the store and the App's mention, the server's. */
    posts: {
      repo: r.repo,
      pull: postPull,
      pullHead: (n: PrNumber) => r.github.pullHead(r.repo, n),
      threads: (n: PrNumber) => r.reviewing.threadComments(r.repo, n),
      ourReviews: (n: PrNumber) => r.reviewing.ourReviews(r.repo, n),
      firstFile: (n: PrNumber) => r.reviewing.firstFile(r.repo, n),
    } satisfies Omit<PostReads, "store" | "mention">,
  };
};
