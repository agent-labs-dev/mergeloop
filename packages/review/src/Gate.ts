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
// - A review whose post was given up, and whose author's retry would owe it again, holds the unit
//   as that (`review_unposted`), not as its status: `ReviewStatus.holdOf`, as every view reads it.
// - A review is of a PR on the branch it merges into, the lane's (`trunk`), whichever layer it is.
//   One of the head made for another branch holds the unit as that (`review_retargeted`), nothing
//   of it started, approved, owed again or changed: a push has the PR reviewed for this one, and
//   back on that branch at the same head, it answers again. A review approved for another branch
//   is never gone on from. One from before the branch was kept answers for any. The Rust keeps no
//   branch on a review: this differs on purpose.
//
// It writes nothing itself: its rows and its events, word for word, go to the step that asked
// (`step`), which commits them together or not at all. What each write will do is decided from
// what it read: the store's rows of the PR, which only the repo's object writes. GitHub's rate
// limit is the caller's to wait out; any other failure to read GitHub is read as the Rust's is.
//
// A layer's decision is made from one value: its ask (the PR, its head, where its changes start,
// its unresolved threads) and every read it makes after, recorded as made (`Reads`). Its key
// with the step is that value, so a decision stands in a step only while all it read is the same:
// any input changed, it is made again, and what the earlier one wrote is discarded with it.
import {
  Hold,
  type PrNumber,
  type RepoName,
  type ReviewSettings,
  ReviewStatus,
} from "@mergeloop/core";
import { GitHub, type GitHubError, type GitHubRateLimited } from "@mergeloop/github";
import {
  answersFor,
  MAX_POST_ROUNDS,
  type ReviewRecord,
  ReviewStore,
  type StoreError,
} from "@mergeloop/store";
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
}

/** What one layer's decision came to: its review as its hold reads it, and what it writes, not yet written. */
interface Decided {
  readonly review: ReviewStatus.Standing;
  readonly started: boolean;
  readonly rows: ReadonlyArray<Effect.Effect<void, StoreError>>;
  readonly events: ReadonlyArray<readonly [string, string]>;
}

/** What a layer's decision is asked of: all of it, the only inputs it has besides its reads. */
interface LayerAsk {
  readonly number: PrNumber;
  readonly head: string;
  /** Where its changes start: the trunk, or the head of the layer below. */
  readonly base: string;
  /** The branch the lane merges into, whichever layer it is: what its review is made for. */
  readonly trunk: string;
  readonly unresolved: number;
}

/**
 * Every input of one decision, in the order it was read: its ask first, then each read. The
 * decision's key is made of it, so no input of a decision is outside its key.
 */
class Reads {
  private readonly log: Array<unknown>;
  constructor(ask: LayerAsk) {
    this.log = [["ask", ask]];
  }
  /** `effect`, read as `what`: its value is an input of the decision. */
  read<A, E, R>(what: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.tap(effect, (a) => Effect.sync(() => void this.log.push([what, a])));
  }
  get key(): string {
    return JSON.stringify(this.log);
  }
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
    // The review off is a decision too: it replaces whatever an earlier ask of the step decided
    // for each layer, as any other does.
    if (!input.review.enabled) {
      for (const [number] of input.heads) input.step.decide(number, `review:${number}:off`);
      return { hold: Option.none(), started: false };
    }
    const reviews: Array<readonly [PrNumber, ReviewStatus.Standing]> = [];
    let unresolvedHold = Option.none<Hold.Hold>();
    let started = false;
    for (const [i, [number, head, unresolved]] of input.heads.entries()) {
      // A layer's own changes start at the layer below.
      const base = i === 0 ? input.trunk : (input.heads[i - 1]?.[1] ?? input.trunk);
      const ask: LayerAsk = { number, head, base, trunk: input.trunk, unresolved };
      const reads = new Reads(ask);
      const decided = yield* decide(input, ask, reads);
      // The same decision, made of the same inputs, stands: nothing of it is written again. Any
      // other is the PR's decision now, and what an earlier one wrote is discarded with it.
      if (input.step.decide(number, `review:${number}:${reads.key}`)) {
        for (const w of decided.rows) input.step.writeRows(number, w);
        for (const [kind, message] of decided.events) input.step.record(number, kind, message);
        started ||= decided.started;
      }
      reviews.push([number, decided.review]);
      if (input.review.require_resolved && unresolved > 0 && Option.isNone(unresolvedHold)) {
        const hold: Hold.Hold = { kind: "unresolved_threads", count: unresolved };
        unresolvedHold = Option.some(input.stacked ? { kind: "layer", number, hold } : hold);
      }
    }
    return {
      hold: Option.orElse(Hold.ofReviews(input.stacked, reviews), () => unresolvedHold),
      started,
    };
  });

/**
 * What decides layer `ask`, and what that writes, made from `ask` and what it reads through
 * `reads` alone: nothing is written here, and no input is read outside `reads`.
 */
const decide = (
  input: GateInput,
  ask: LayerAsk,
  reads: Reads,
): Effect.Effect<Decided, StoreError | GitHubRateLimited, ReviewStore | GitHub> =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    const gh = yield* GitHub;
    const { now } = input;
    const { number, head, base, trunk, unresolved } = ask;
    const latest = yield* reads.read("latest", store.latestReview(number));
    if (Option.isSome(latest) && latest.value.headSha === head && latest.value.status !== "stale") {
      const r = latest.value;
      if (!answersFor(r, trunk)) return retargeted(r, trunk);
      // `approveResolved` approves a review of changes no human answered, as `resolved` asks.
      if (
        resolved(r, unresolved) &&
        (yield* reads.read("noneOpenNow", noneOpenNow(input.repo, number)))
      ) {
        return {
          review: ReviewStatus.standing("approved"),
          started: false,
          rows: [Effect.asVoid(store.approveResolved(r.id, now))],
          events: [["review-resolved", "the author resolved every comment"]],
        };
      }
      return { review: r, started: false, rows: reowed(store, r, now), events: [] };
    }
    const reviews = yield* reads.read("reviews", store.reviewsOf(number, Number.MAX_SAFE_INTEGER));
    const atHead = reviews.find((r) => r.headSha === head);
    // A head with a review of its own keeps it, as `startReview` would: a stale one runs
    // again, any other stands, and nothing is read, written or told for it.
    if (atHead !== undefined && atHead.status !== "stale") {
      if (!answersFor(atHead, trunk)) return retargeted(atHead, trunk);
      return {
        review: atHead,
        started: false,
        rows: reowed(store, atHead, now),
        events: [],
      };
    }
    const diffId = yield* reads.read(
      "diffId",
      gh
        .diffId(input.repo, base, head)
        .pipe(orElse("could not read the PR's diff", number, Option.none<string>())),
    );
    const todo = yield* unreviewed(input.repo, number, reviews, base, trunk, head, diffId, reads);
    // `carryReview` copies an approved review to a head that has none.
    if (todo.kind === "nothing" && atHead === undefined) {
      return {
        review: ReviewStatus.standing("approved"),
        started: false,
        rows: [Effect.asVoid(store.carryReview(number, todo.approved, head, trunk, now))],
        events: [["review-carried", "its changes are those of the head it approved"]],
      };
    }
    const since = todo.kind === "after" ? Option.some(todo.at) : Option.none<string>();
    const events: Array<readonly [string, string]> =
      todo.kind === "after"
        ? [
            [
              "review-since",
              `it approved the changes up to ${todo.at.slice(0, 7)}: only the commits pushed after it are reviewed`,
            ],
          ]
        : [];
    // `startReview` makes a pending review, or waits a stale one's again.
    return {
      review: ReviewStatus.standing("pending"),
      started: true,
      rows: [Effect.asVoid(store.startReview(number, head, trunk, diffId, since, now))],
      events,
    };
  });

/** Review `r` of the head, made for another branch than `trunk`: it holds, and nothing is written. */
const retargeted = (r: ReviewRecord, trunk: string): Decided => ({
  review: {
    ...ReviewStatus.standing(r.status),
    retargeted: { reviewed_for: Option.getOrElse(r.trunk, () => trunk), trunk },
  },
  started: false,
  rows: [],
  events: [],
});

/**
 * A concluded review the gate stands on, whose post was dropped as its PR left the queue: the PR
 * is back on its head, so the same post is owed again, in the tick's own commit. None otherwise.
 */
const reowed = (
  store: ReviewStore["Service"],
  r: ReviewRecord,
  now: number,
): ReadonlyArray<Effect.Effect<void, StoreError>> =>
  // Below the cap, here as in the store: a row past it, should the cap ever be lowered, writes
  // nothing on each tick, and holds no merge asked of it.
  r.postEnded === "dropped" && (r.postRound ?? 0) < MAX_POST_ROUNDS
    ? [Effect.asVoid(store.reowePost(r.id, now))]
    : [];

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
 * What of PR `number`'s new `head` the agent has yet to review for `trunk`, from its newest
 * finished review of `reviews` for `trunk` or for any branch, newest first, once that approved.
 * The Rust's `unreviewed`, which keeps no branch: one made for another does not answer here.
 */
const unreviewed = (
  repo: RepoName,
  number: PrNumber,
  reviews: ReadonlyArray<ReviewRecord>,
  base: string,
  trunk: string,
  head: string,
  diffId: Option.Option<string>,
  reads: Reads,
): Effect.Effect<Unreviewed, GitHubRateLimited, GitHub> =>
  Effect.gen(function* () {
    // A review that has yet to finish is of a head the PR left.
    const finished = reviews.find(
      (r) =>
        r.status !== "pending" &&
        r.status !== "running" &&
        r.status !== "stale" &&
        answersFor(r, trunk),
    );
    if (finished === undefined || finished.status !== "approved") return { kind: "all" };
    const id = finished.diffId;
    if (Option.isSome(id) && Option.isSome(diffId) && diffId.value === id.value) {
      return { kind: "nothing", approved: finished.headSha };
    }
    const at = yield* reads.read(
      "approvedWithin",
      approvedWithin(repo, base, finished.headSha, id, head).pipe(
        orElse("could not read the PR's commits", number, Option.none<string>()),
      ),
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
