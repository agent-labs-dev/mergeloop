// The post of a concluded review, as the worker reads it before it sends anything: the review,
// whether it is still the PR's newest, MergeLoop's threads on the PR, whether this end's review
// is on GitHub already, and the PR's first file; the plan's input (`Post.ts`) from them.
//
// Owed: the review still has the count of ends the post was listed for, and is ended; else an
// author's retry came between, and nothing is sent.
//
// Newest: the review GitHub's head of the PR has in the store now (`reviewAtHead`, the newest
// review of that very head) is this one. A fork's head is read from the PR's pull ref, as the
// queue reads it when it starts a fork's review: GraphQL's lags it. Where GitHub no longer has
// that ref, the head it gave for the PR is read instead. So a newer head pushed before its review exists makes
// this one not the newest, and a force-push back to this review's head makes it the newest again,
// whatever reviews of other heads came between.
//
// Once: the threads are read before the reviews. This end's review is posted where a review of
// MergeLoop's bot ends in its mark, or a thread MergeLoop started does: the threads a review opens
// go out with it, so a lag of the reviews' read behind the threads' never posts it twice.
import { type PrNumber, type RepoName, ReviewStatus } from "@mergeloop/core";
import {
  COMMENTS_IN_BODY,
  type CommentedThread,
  GitHubNotFound,
  type OtherReview,
  type ReviewsRead,
} from "@mergeloop/github";
import type { PostDue, ReviewRecord, ReviewStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { REVIEW_MARKS } from "./Pass.ts";
import {
  endsInMark,
  type PostInput,
  type PostThread,
  postMark,
  readOpened,
  started,
} from "./Post.ts";
import type { PullNow, Told } from "./Worker.ts";

/** The PR as the post reads it: the worker's read, and its author's login, none for one gone. */
export type PostPull = PullNow & {
  readonly author: Option.Option<string>;
  /** The logins already asked for a review on the PR, as its read shows them: none for none read. */
  readonly requested?: ReadonlyArray<string>;
};

export interface PostReads {
  readonly repo: RepoName;
  /**
   * How the summary calls the App into a thread: `@` and its login. Read with the post's other
   * reads, only where a post is to be made, its failure theirs.
   */
  readonly mention: Effect.Effect<string, unknown>;
  readonly store: Pick<ReviewStore["Service"], "review" | "reviewAtHead">;
  readonly pull: (pr: PrNumber) => Effect.Effect<PostPull, unknown>;
  /**
   * Whether the PR, as `pull` read it, is still told to merge: open, labeled, in a lane. The
   * conclusion's check before it concludes (`reads`' `told`).
   */
  readonly told: (pr: PrNumber, now: PullNow) => Effect.Effect<Told, unknown>;
  /** The PR's head from its pull ref, `refs/pull/<n>/head`: a fork's real head. */
  readonly pullHead: (pr: PrNumber) => Effect.Effect<string, unknown>;
  /** The PR's review threads, each comment with whether MergeLoop's bot wrote it. */
  readonly threads: (pr: PrNumber) => Effect.Effect<ReadonlyArray<CommentedThread>, unknown>;
  /** The PR's reviews: the bodies of MergeLoop's own, and everyone else's. */
  readonly ourReviews: (pr: PrNumber) => Effect.Effect<ReviewsRead, unknown>;
  readonly firstFile: (pr: PrNumber) => Effect.Effect<Option.Option<string>, unknown>;
}

/** What a post owed reads as. */
export type PostRead =
  /** Its review is not in the store: nothing to send or settle. */
  | { readonly kind: "missing" }
  /** Its review is no longer at the end the post was listed for, or not ended: nothing sent. */
  | { readonly kind: "moved"; readonly review: ReviewRecord }
  /** Its PR no longer told to merge: closed, its label gone, or in no lane. Nothing is sent. */
  | { readonly kind: "left"; readonly review: ReviewRecord; readonly retargeted?: true }
  /** No longer the PR's newest: it writes nothing. */
  | { readonly kind: "superseded"; readonly review: ReviewRecord }
  /**
   * The PR's newest: the plan's input; where its review is posted already, where its comments
   * went; the PR's author, never asked for a review; those already asked, not asked again; and
   * those who reviewed this head, whom GitHub no longer shows as asked, not asked again either.
   */
  | {
      readonly kind: "ready";
      readonly review: ReviewRecord;
      readonly input: PostInput;
      readonly placed: Option.Option<Placed>;
      readonly author: Option.Option<string>;
      readonly requested: ReadonlyArray<string>;
      /** Those who reviewed this head, the review neither pending nor dismissed. */
      readonly reviewed: ReadonlyArray<string>;
    };

/**
 * Who reviewed `head`: a review of that commit neither pending (not yet submitted) nor dismissed.
 * GitHub no longer shows them as asked for a review; asked again, they are pinged again. One who
 * reviewed an earlier head only is asked as anyone else.
 */
export const reviewedHead = (others: ReadonlyArray<OtherReview>, head: string) =>
  others
    .filter(
      (o) =>
        o.commitId === head &&
        o.state !== undefined &&
        o.state !== "PENDING" &&
        o.state !== "DISMISSED",
    )
    .map((o) => o.login);

/** The statuses of a review that ended: what a post is owed for. */
export const ENDED: ReadonlySet<ReviewStatus.ReviewStatus> = new Set([
  "asks",
  "failed",
  "approved",
  "changes",
]);

/** Where a posted review's comments went, as GitHub shows them. */
export type Placed =
  /**
   * On their lines: the findings it opened a thread for, by their place in its findings, as its
   * body lists them; none for a review posted before its body listed them.
   */
  | { readonly kind: "lines"; readonly opened: Option.Option<ReadonlyArray<number>> }
  /** Into its own body: it opened no thread. */
  | { readonly kind: "body" }
  /** Seen by a thread of its own, its review not read yet: what it opened cannot be read yet. */
  | { readonly kind: "behind" }
  /** Its body ends otherwise, or lists what it opened in a form that does not read. */
  | { readonly kind: "unknown" };

/**
 * Where the comments of `mark`'s review went, where it is posted: none where it is not. Read off
 * the body of MergeLoop's review ending in `mark`, from the lines MergeLoop writes last:
 *
 * - the line before `mark` is `COMMENTS_IN_BODY` where its comments went into its body;
 * - else it is `REVIEW_MARKS[0]`, and the line before that, `openedMark`, lists what it opened;
 *   a review whose body has no such line was posted before it did (`opened` none), and one whose
 *   line does not read is `unknown`.
 *
 * Where no such review is read but a thread MergeLoop started ends in `mark`, the review is
 * posted and its body not read yet: `behind`.
 */
export const placedBy = (
  mark: string,
  threads: ReadonlyArray<PostThread>,
  reviews: ReadonlyArray<string>,
): Option.Option<Placed> => {
  const body = reviews.find((b) => endsInMark(b, mark));
  if (body === undefined)
    return threads.some((t) => started(t) && endsInMark(t.comments[0]?.body ?? "", mark))
      ? Option.some({ kind: "behind" })
      : Option.none();
  const before = body.trimEnd().slice(0, -mark.length).trimEnd();
  if (before.endsWith(COMMENTS_IN_BODY)) return Option.some({ kind: "body" });
  if (!before.endsWith(REVIEW_MARKS[0])) return Option.some({ kind: "unknown" });
  const rest = before.slice(0, -REVIEW_MARKS[0].length).trimEnd();
  const line = rest.slice(rest.lastIndexOf("\n") + 1);
  if (!line.startsWith("<!-- mergeloop-opened"))
    return Option.some({ kind: "lines", opened: Option.none() });
  return Option.match(readOpened(line), {
    onNone: () => Option.some({ kind: "unknown" } as const),
    onSome: (places) => Option.some({ kind: "lines", opened: Option.some(places) } as const),
  });
};

/** Whether `mark`'s review is posted: a review of MergeLoop's, or a thread it started, ends in it. */
export const postedAlready = (
  mark: string,
  threads: ReadonlyArray<PostThread>,
  reviews: ReadonlyArray<string>,
): boolean => Option.isSome(placedBy(mark, threads, reviews));

/** Reads post owed `due`: its review, whether it is the newest, and the plan's input. */
export const readPost =
  (deps: PostReads) =>
  (due: PostDue): Effect.Effect<PostRead, unknown> =>
    Effect.gen(function* () {
      const found = yield* deps.store.review(due.review);
      if (Option.isNone(found)) {
        yield* Effect.logWarning("a post owed has no review: nothing is sent").pipe(
          Effect.annotateLogs({ review: due.review, end: due.end }),
        );
        return { kind: "missing" } as const;
      }
      const r = found.value;
      if (r.ends !== due.end || !ENDED.has(r.status)) return { kind: "moved", review: r } as const;
      const pull = yield* deps.pull(r.number);
      // Nothing is posted to a PR merging into another branch than its review was made for: owed
      // again once it is back on that branch, at this head.
      if (!ReviewStatus.answersFor(r, pull.trunk))
        return { kind: "left", review: r, retargeted: true } as const;
      // Nothing is posted to a PR no longer asking to be merged, as nothing is concluded for one.
      if (!(yield* deps.told(r.number, pull)).requested)
        return { kind: "left", review: r } as const;
      // A fork's pull ref GitHub no longer has: the head it gave for the PR.
      const head = pull.fork
        ? yield* Effect.catch(deps.pullHead(r.number), (e) =>
            e instanceof GitHubNotFound && e.pr === undefined
              ? Effect.succeed(pull.head)
              : Effect.fail(e),
          )
        : pull.head;
      const atHead = yield* deps.store.reviewAtHead(r.number, head);
      if (!Option.exists(atHead, (h) => h.id === r.id))
        return { kind: "superseded", review: r } as const;
      // The threads first: see the top of this file.
      const threads = yield* deps.threads(r.number);
      const reviews = yield* deps.ourReviews(r.number);
      const firstFile = yield* deps.firstFile(r.number);
      const placed = placedBy(postMark(r.id, due.end), threads, reviews.ours);
      const input: PostInput = {
        review: r,
        end: due.end,
        repo: deps.repo,
        number: r.number,
        mention: yield* deps.mention,
        threads,
        posted: Option.isSome(placed),
        newest: true,
        firstFile,
      };
      return {
        kind: "ready",
        review: r,
        input,
        placed,
        author: pull.author,
        requested: pull.requested ?? [],
        reviewed: reviewedHead(reviews.others, r.headSha),
      } as const;
    });
