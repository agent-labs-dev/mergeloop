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
import type { PrNumber, RepoName, ReviewStatus } from "@mergeloop/core";
import { COMMENTS_IN_BODY, type CommentedThread, GitHubNotFound } from "@mergeloop/github";
import type { PostDue, ReviewRecord, ReviewStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { REVIEW_MARKS } from "./Pass.ts";
import { endsInMark, type PostInput, type PostThread, postMark, started } from "./Post.ts";
import type { PullNow } from "./Worker.ts";

/** The PR as the post reads it: the worker's read, and its author's login, none for one gone. */
export type PostPull = PullNow & { readonly author: Option.Option<string> };

export interface PostReads {
  readonly repo: RepoName;
  /** How the summary calls the App into a thread: `@` and its login. */
  readonly mention: string;
  readonly store: Pick<ReviewStore["Service"], "review" | "reviewAtHead">;
  readonly pull: (pr: PrNumber) => Effect.Effect<PostPull, unknown>;
  /** The PR's head from its pull ref, `refs/pull/<n>/head`: a fork's real head. */
  readonly pullHead: (pr: PrNumber) => Effect.Effect<string, unknown>;
  /** The PR's review threads, each comment with whether MergeLoop's bot wrote it. */
  readonly threads: (pr: PrNumber) => Effect.Effect<ReadonlyArray<CommentedThread>, unknown>;
  /** The bodies of the PR's reviews MergeLoop's bot wrote. */
  readonly ourReviews: (pr: PrNumber) => Effect.Effect<ReadonlyArray<string>, unknown>;
  readonly firstFile: (pr: PrNumber) => Effect.Effect<Option.Option<string>, unknown>;
}

/** What a post owed reads as. */
export type PostRead =
  /** Its review is not in the store: nothing to send or settle. */
  | { readonly kind: "missing" }
  /** Its review is no longer at the end the post was listed for, or not ended: nothing sent. */
  | { readonly kind: "moved"; readonly review: ReviewRecord }
  /** No longer the PR's newest: it writes nothing. */
  | { readonly kind: "superseded"; readonly review: ReviewRecord }
  /**
   * The PR's newest: the plan's input; where its review is posted already, where its comments
   * went; and the PR's author, never asked for a review.
   */
  | {
      readonly kind: "ready";
      readonly review: ReviewRecord;
      readonly input: PostInput;
      readonly placed: Option.Option<Placed>;
      readonly author: Option.Option<string>;
    };

/** The statuses of a review that ended: what a post is owed for. */
export const ENDED: ReadonlySet<ReviewStatus.ReviewStatus> = new Set([
  "asks",
  "failed",
  "approved",
  "changes",
]);

/**
 * Where a posted review's comments went: on their lines, seen as a thread of its own (`threads`:
 * the threads read have caught up) or read from its body alone (`lines`: they may lag); or into
 * its own body (`body`).
 */
export type Placed = "threads" | "lines" | "body" | "unknown";

/**
 * Where the comments of `mark`'s review went, where it is posted: none where it is not. A thread
 * MergeLoop started ending in `mark` went out with it, on its line (`threads`). Else a review of MergeLoop's
 * ending in `mark`: the line before that mark is MergeLoop's own, `REVIEW_MARKS[0]` where its
 * comments went on their lines, `COMMENTS_IN_BODY` where they went into its body; any other is
 * `unknown`.
 */
export const placedBy = (
  mark: string,
  threads: ReadonlyArray<PostThread>,
  reviews: ReadonlyArray<string>,
): Option.Option<Placed> => {
  if (threads.some((t) => started(t) && endsInMark(t.comments[0]?.body ?? "", mark)))
    return Option.some("threads");
  const body = reviews.find((b) => endsInMark(b, mark));
  if (body === undefined) return Option.none();
  const before = body.trimEnd().slice(0, -mark.length).trimEnd();
  if (before.endsWith(COMMENTS_IN_BODY)) return Option.some("body");
  if (before.endsWith(REVIEW_MARKS[0])) return Option.some("lines");
  return Option.some("unknown");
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
      const placed = placedBy(postMark(r.id, due.end), threads, reviews);
      const input: PostInput = {
        review: r,
        end: due.end,
        repo: deps.repo,
        number: r.number,
        mention: deps.mention,
        threads,
        posted: Option.isSome(placed),
        newest: true,
        firstFile,
      };
      return { kind: "ready", review: r, input, placed, author: pull.author } as const;
    });
