// The agent's review as the queue's first gate: the Rust's `review_hold`, `unreviewed` and
// `approved_within` (`crates/mergepatrol/src/queue.rs`). For a unit and its layers' heads now, the
// review that decides each, read from the repo's `ReviewStore`, and what holds the unit, if any.
//
// - An approval is of a head. A head whose changes are those of the head it approved (an equal
//   diff id, as GitHub computes it from the head's changes since its base) keeps it: a rebase that
//   only replays the commits does. Else, a head whose older commits are the approved head's, or a
//   rebase of it, with commits on top, is reviewed from there: only what was pushed after. Else
//   the whole PR is reviewed: an amend, a squash, a resolved conflict, or anything GitHub cannot
//   say enough about. The diff id is the only proof an approval moves on: a head the queue made
//   is compared as any other.
// - The author resolved every thread of what was sent back to them alone, and none is open on
//   GitHub now: the review approves, and the unit goes on.
// - A stale review of the head the lane sees (the worker read GitHub before it caught up) runs
//   again; so does a review of a head the PR left.
// - A repo that requires its threads resolved is held while any is open, after the review.
//
// It writes nothing itself: its rows and its events, word for word, go to the step that asked
// (`step`), which commits them together or not at all. What each write will do is decided from
// what it read: the store's rows of the PR, which only the repo's object writes. GitHub's rate
// limit is the caller's to wait out; any other failure to read GitHub is read as the Rust's is.
import {
  Hold,
  type PrNumber,
  type RepoName,
  type ReviewSettings,
  type ReviewStatus,
} from "@mergeloop/core";
import { GitHub, type GitHubError, type GitHubRateLimited } from "@mergeloop/github";
import { type ReviewRecord, ReviewStore, type StoreError } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/**
 * What the step lets the gate write, committed with the step or not at all. Each write is of the
 * gate's decision for a PR, and a later decision for the PR discards an earlier one's: the step
 * commits only the last decision made for each PR.
 */
export interface Step {
  /**
   * Starts the decision `key` for PR `pr`, discarding what an earlier one for `pr` wrote. False
   * when `pr`'s decision is `key` already: it stands, and is not made again.
   */
  readonly decide: (pr: PrNumber, key: string) => boolean;
  /** An event of `pr`'s decision, as the Rust's `record` writes it. */
  readonly record: (pr: PrNumber, kind: string, message: string) => void;
  /** A write of the review's own rows, of `pr`'s decision. */
  readonly writeRows: (pr: PrNumber, write: Effect.Effect<void, StoreError>) => void;
  /** What each decision of this step came to, by key. */
  readonly decided: Map<string, unknown>;
}

/** What one layer's head was decided to be in a step. */
interface Decided {
  readonly status: ReviewStatus.ReviewStatus;
}

export interface GateInput {
  readonly repo: RepoName;
  /** Where the bottom layer's changes start. */
  readonly trunk: string;
  /** The review settings `read_repo` made: the workspace's, the repo's over them. */
  readonly review: ReviewSettings.ReviewSettings;
  readonly stacked: boolean;
  /** Each layer's (PR, head, unresolved review threads), bottom to top. */
  readonly heads: ReadonlyArray<readonly [PrNumber, string, number]>;
  readonly now: number;
  readonly step: Step;
}

export interface GateDecision {
  /** What holds the unit; none lets it on. */
  readonly hold: Option.Option<Hold.Hold>;
  /** Whether it starts a review: the worker is to be woken once the step commits. */
  readonly started: boolean;
}

/** What of a PR's new head the agent has yet to review. */
type Unreviewed =
  /** Nothing: its changes are those of the head `approved`. */
  | { readonly kind: "nothing"; readonly approved: string }
  /** The commits after `at`, a commit whose changes an approved head's are. */
  | { readonly kind: "after"; readonly at: string }
  | { readonly kind: "all" };

/** A GitHub failure read as the Rust reads it, but the rate limit, which is the loop's. */
const orElse =
  <B>(what: string, pr: PrNumber, fallback: B) =>
  <A, R>(effect: Effect.Effect<A, GitHubError, R>): Effect.Effect<A | B, GitHubRateLimited, R> =>
    effect.pipe(
      Effect.catch((e) =>
        e._tag === "GitHubRateLimited"
          ? Effect.fail(e)
          : Effect.logWarning(what).pipe(
              Effect.annotateLogs({ pr, error: String(e) }),
              Effect.as(fallback),
            ),
      ),
    );

/** The Rust's `review_hold`. */
export const reviewHold = (
  input: GateInput,
): Effect.Effect<GateDecision, StoreError | GitHubRateLimited, ReviewStore | GitHub> =>
  Effect.gen(function* () {
    if (!input.review.enabled) return { hold: Option.none(), started: false };
    const statuses: Array<readonly [PrNumber, ReviewStatus.ReviewStatus]> = [];
    let unresolvedHold = Option.none<Hold.Hold>();
    let started = false;
    for (const [i, [number, head, unresolved]] of input.heads.entries()) {
      // A layer's own changes start at the layer below.
      const base = i === 0 ? input.trunk : (input.heads[i - 1]?.[1] ?? input.trunk);
      const key = `review:${number}@${head}:${base}`;
      // A decision for the PR already made in this step at this head and base stands; any other
      // is made, and what an earlier one wrote for the PR is discarded with it.
      if (input.step.decide(number, key)) {
        const layer = yield* decide(input, number, base, head, unresolved);
        started ||= layer.started;
        input.step.decided.set(key, { status: layer.status } satisfies Decided);
      }
      const decided = input.step.decided.get(key) as Decided;
      statuses.push([number, decided.status]);
      if (input.review.require_resolved && unresolved > 0 && Option.isNone(unresolvedHold)) {
        const hold: Hold.Hold = { kind: "unresolved_threads", count: unresolved };
        unresolvedHold = Option.some(input.stacked ? { kind: "layer", number, hold } : hold);
      }
    }
    return {
      hold: Option.orElse(Hold.ofReviews(input.stacked, statuses), () => unresolvedHold),
      started,
    };
  });

/** What decides PR `number`'s `head`, whose changes start at `base`, and what that writes. */
const decide = (
  input: GateInput,
  number: PrNumber,
  base: string,
  head: string,
  unresolved: number,
): Effect.Effect<
  Decided & { readonly started: boolean },
  StoreError | GitHubRateLimited,
  ReviewStore | GitHub
> =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    const gh = yield* GitHub;
    const { step, now } = input;
    const latest = yield* store.latestReview(number);
    if (Option.isSome(latest) && latest.value.headSha === head && latest.value.status !== "stale") {
      const r = latest.value;
      // `approveResolved` approves a review of changes no human answered, as `resolved` asks.
      if (resolved(r, unresolved) && (yield* noneOpenNow(input.repo, number))) {
        step.writeRows(number, Effect.asVoid(store.approveResolved(r.id, now)));
        step.record(number, "review-resolved", "the author resolved every comment");
        return { status: "approved", started: false };
      }
      return { status: r.status, started: false };
    }
    const reviews = yield* store.reviewsOf(number, Number.MAX_SAFE_INTEGER);
    const atHead = reviews.find((r) => r.headSha === head);
    // A head with a review of its own keeps it, as `startReview` would: a stale one runs
    // again, any other stands, and nothing is read, written or told for it.
    if (atHead !== undefined && atHead.status !== "stale") {
      return { status: atHead.status, started: false };
    }
    const diffId = yield* gh
      .diffId(input.repo, base, head)
      .pipe(orElse("could not read the PR's diff", number, Option.none<string>()));
    const todo = yield* unreviewed(input.repo, number, reviews, base, head, diffId);
    // `carryReview` copies an approved review to a head that has none.
    if (todo.kind === "nothing" && atHead === undefined) {
      step.writeRows(number, Effect.asVoid(store.carryReview(number, todo.approved, head, now)));
      step.record(number, "review-carried", "its changes are those of the head it approved");
      return { status: "approved", started: false };
    }
    const since = todo.kind === "after" ? Option.some(todo.at) : Option.none<string>();
    if (todo.kind === "after") {
      step.record(
        number,
        "review-since",
        `it approved the changes up to ${todo.at.slice(0, 7)}: only the commits pushed after it are reviewed`,
      );
    }
    // `startReview` makes a pending review, or waits a stale one's again.
    step.writeRows(number, Effect.asVoid(store.startReview(number, head, diffId, since, now)));
    return { status: "pending", started: true };
  });

/**
 * Whether the author resolved what the agent's review sent back to them alone: each finding had
 * a thread, and no thread on the PR is left open. The Rust's `resolved`.
 */
const resolved = (r: ReviewRecord, unresolved: number): boolean => {
  const sentBack = r.findings.filter((f) => f.sent_back);
  return (
    r.status === "changes" &&
    Option.isNone(r.answeredBy) &&
    unresolved === 0 &&
    sentBack.length > 0 &&
    sentBack.every((f) => f.threaded)
  );
};

/** None open on GitHub now; a read that fails says some may be. The Rust's `none_open_now`. */
const noneOpenNow = (repo: RepoName, number: PrNumber) =>
  Effect.flatMap(GitHub, (gh) => gh.unresolvedThreads(repo, number)).pipe(
    Effect.map((n) => n === 0),
    orElse("could not read the PR's unresolved threads", number, false),
  );

/**
 * What of PR `number`'s new `head` the agent has yet to review, from its newest finished review
 * of `reviews`, newest first, once that approved. The Rust's `unreviewed`.
 */
const unreviewed = (
  repo: RepoName,
  number: PrNumber,
  reviews: ReadonlyArray<ReviewRecord>,
  base: string,
  head: string,
  diffId: Option.Option<string>,
): Effect.Effect<Unreviewed, GitHubRateLimited, GitHub> =>
  Effect.gen(function* () {
    // A review that has yet to finish is of a head the PR left.
    const finished = reviews.find(
      (r) => r.status !== "pending" && r.status !== "running" && r.status !== "stale",
    );
    if (finished === undefined || finished.status !== "approved") return { kind: "all" };
    const id = finished.diffId;
    if (Option.isSome(id) && Option.isSome(diffId) && diffId.value === id.value) {
      return { kind: "nothing", approved: finished.headSha };
    }
    const at = yield* approvedWithin(repo, base, finished.headSha, id, head).pipe(
      orElse("could not read the PR's commits", number, Option.none<string>()),
    );
    return Option.match(at, {
      onNone: (): Unreviewed => ({ kind: "all" }),
      onSome: (a): Unreviewed => ({ kind: "after", at: a }),
    });
  });

/**
 * The commit of `head` whose changes are those of `approved` (diff id `id`, if it has one), with
 * more commits on top of it: as many commits from `base` as `approved` has. The Rust's
 * `approved_within`.
 */
const approvedWithin = (
  repo: RepoName,
  base: string,
  approved: string,
  id: Option.Option<string>,
  head: string,
): Effect.Effect<Option.Option<string>, GitHubError, GitHub> =>
  Effect.gen(function* () {
    const gh = yield* GitHub;
    const was = yield* gh.commits(repo, base, approved);
    if (Option.isNone(was)) return Option.none();
    const now = yield* gh.commits(repo, base, head);
    if (Option.isNone(now)) return Option.none();
    const at = was.value.length > 0 ? now.value[was.value.length - 1] : undefined;
    if (at === undefined || now.value.length === was.value.length) return Option.none();
    // On the approved head itself, no rebase moved it.
    if (at === approved) return Option.some(at);
    if (Option.isSome(id) && Option.contains(yield* gh.diffId(repo, base, at), id.value)) {
      return Option.some(at);
    }
    return Option.none();
  });
