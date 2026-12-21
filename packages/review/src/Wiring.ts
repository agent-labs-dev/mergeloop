// The review's dependencies on the repo's store and the PR's read, as the server will give them:
// plain adapters, each a door of the store's or a field of a read already made. Nothing calls
// them yet.
import type { PullRequest } from "@mergeloop/github";
import {
  concludeSaying,
  finishReviewSaying,
  postDoneSaying,
  questionReplyDoneSaying,
  type RepoStore,
  type ReviewStore,
} from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { AnswerSends } from "./Answers.ts";
import type { ConclusionDeps } from "./Conclusion.ts";
import { endKey } from "./Keys.ts";
import type { PostPull } from "./Posting.ts";
import type { PostPass, PostSends } from "./Sending.ts";
import type { PullNow, WorkerDeps } from "./Worker.ts";

type Reviews = ReviewStore["Service"];
type Repo = RepoStore["Service"];

/**
 * The posts owed, how long each has been owed (when its end's line was recorded, by `endKey`, or,
 * owed again after a drop, the later of that and when it was owed again), and a try that left one
 * owed kept (`postTried`).
 */
export const postPass = (store: Reviews, repo: Repo): PostPass => ({
  postsDue: store.postsDue,
  owedSince: (due) =>
    Effect.map(repo.recordedAt(endKey(due.review, due.end)), (said) => {
      const again = due.owedAt;
      if (again === undefined) return said;
      return Option.some(
        Option.match(said, { onNone: () => again, onSome: (t) => Math.max(t, again) }),
      );
    }),
  tried: (due, now) => store.postTried(due.review, due.end, now),
  begun: (due) => store.postBegun(due.review, due.end),
});

/** A post settled, its line, if any, recorded in the same commit. */
export const settle = (store: Reviews, repo: Repo): PostSends["settle"] =>
  postDoneSaying(store, repo);

/** An answer's reply settled, its line, if any, recorded in the same commit. */
export const answerSettle =
  (store: Reviews, repo: Repo): AnswerSends["settle"] =>
  (due, said, now) =>
    questionReplyDoneSaying(store, repo)(due.review, due.question, now, said);

/** A review concluded, its end's line as the conclusion keyed it, unchanged. */
export const concluded =
  (store: Reviews, repo: Repo): ConclusionDeps["concluded"] =>
  (r, by, end, said, now) =>
    concludeSaying(store, repo)(r.id, by, end, now, said);

/** A review its worker ended failed, under its claim, its end's line unchanged. */
export const failed =
  (store: Reviews, repo: Repo): WorkerDeps["failed"] =>
  (r, done, said, now) =>
    finishReviewSaying(store, repo)(r.id, r.claim, done, now, said);

/** The PR as the post reads it: the worker's read, and its author's login from the PR's read. */
export const postPull = (now: PullNow, pr: PullRequest.PullRequest): PostPull => ({
  ...now,
  author: Option.map(pr.details.author, (a) => a.login),
  requested: pr.details.requestedReviewers.map((a) => a.login),
});
