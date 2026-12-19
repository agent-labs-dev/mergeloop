// What the post of a concluded review writes to GitHub, as the Rust's `post` and `publish`
// (`crates/mergepatrol/src/review.rs`) write it, built as a plan of steps from the review's end
// and what GitHub shows now; the worker sends the steps in order. Pure: it reads and writes
// nothing.
//
// Once: every comment it writes carries the mark of its review and its end (`postMark`). A plan
// built again after a post was cut short leaves out what that end already wrote: a thread it
// opened, a reply it made anywhere in a thread (a person may have replied after it), and its
// review, which the worker reads by the same mark.
//
// Unlike the Rust, on purpose: a review that did not judge (its error set, whatever its status
// says since) clears no thread and dismisses nothing; and the post of an older head's review,
// owed after a newer head's was posted, reopens, clears and dismisses nothing of the newer one's.
import { type PrNumber, type RepoName, Review } from "@mergeloop/core";
import type { ThreadComment, Verdict } from "@mergeloop/github";
import type { ReviewRecord } from "@mergeloop/store";
import * as Option from "effect/Option";
import { clears, dismisses, held } from "./Decide.ts";
import { REVIEW_MARKS } from "./Pass.ts";
import { reviewBody } from "./ReviewBody.ts";
import { REPLY_MARK, stillHolds, threadBody } from "./ThreadText.ts";

/** The mark of review `review`'s end `end` on every comment its post writes. */
export const postMark = (review: number, end: number): string =>
  `<!-- mergeloop-post ${review}:${end} -->`;

/** A thread of MergeLoop's on the PR, as the plan reads it. */
export interface PostThread {
  /** Its GraphQL id, to resolve or reopen it by. */
  readonly id: string;
  readonly resolved: boolean;
  /** The comment that starts it, to reply to. */
  readonly commentId: number;
  /** Every comment's body, its first first. */
  readonly bodies: ReadonlyArray<string>;
}

/** One write of a post, in the order it is made. */
export type PostStep =
  /** A finding still held, its thread resolved: opened again before its reply. */
  | { readonly kind: "reopen"; readonly finding: string; readonly thread: string }
  /** A finding still held: said again in its thread. */
  | {
      readonly kind: "reply";
      readonly finding: string;
      readonly commentId: number;
      readonly body: string;
    }
  /** The review: its summary, and a thread for each finding held that has none, on `head`. */
  | {
      readonly kind: "review";
      readonly head: string;
      readonly verdict: Verdict;
      readonly body: string;
      readonly comments: ReadonlyArray<ThreadComment>;
    }
  /** A thread whose finding no longer holds: said so in it. */
  | { readonly kind: "clear"; readonly commentId: number; readonly body: string }
  /** That thread resolved. */
  | { readonly kind: "resolve"; readonly thread: string }
  /** MergeLoop's earlier request for changes dismissed, nothing it asked for holding. */
  | { readonly kind: "dismiss"; readonly message: string }
  /** Whom the review asks, asked for their review. */
  | { readonly kind: "request"; readonly asked: ReadonlyArray<string> };

export interface PostInput {
  readonly review: Pick<
    ReviewRecord,
    | "id"
    | "headSha"
    | "error"
    | "refused"
    | "ranOut"
    | "summary"
    | "findings"
    | "asked"
    | "answeredBy"
  >;
  /** The end the post is owed for, as `postsDue` lists it. */
  readonly end: number;
  readonly repo: RepoName;
  readonly number: PrNumber;
  /** How the summary calls the App into a thread: `@` and its login. */
  readonly mention: string;
  /** MergeLoop's threads on the PR now. */
  readonly threads: ReadonlyArray<PostThread>;
  /** Whether this end's review is on GitHub already, found by its mark. */
  readonly posted: boolean;
  /** Whether the review is the PR's newest: an older one's post touches no newer one's thread. */
  readonly newest: boolean;
  /** The PR's first file, where a finding about the whole PR goes. */
  readonly firstFile: Option.Option<string>;
}

/** The finding title a thread of MergeLoop's is about. */
const titleOf = (t: PostThread) => Review.findingTitle(t.bodies[0] ?? "");

/**
 * The steps of the post of `i.review`'s end `i.end`, and the findings that then have a thread:
 * what the Rust's `post` writes, less what this end wrote already.
 */
export const planPost = (
  i: PostInput,
): { readonly steps: ReadonlyArray<PostStep>; readonly threaded: ReadonlyArray<string> } => {
  const r = i.review;
  const mark = postMark(r.id, i.end);
  const marked = (body: string) => `${body}\n${mark}`;
  const ours = (t: PostThread) => t.bodies.some((b) => b.includes(mark));
  const short = r.headSha.slice(0, 7);
  const judged = Option.isNone(r.error);
  const holding = held(r.findings);
  const steps: Array<PostStep> = [];
  const threaded: Array<string> = [];
  const comments: Array<ThreadComment> = [];
  for (const f of holding) {
    const title = Review.threadTitle(f.finding.title);
    const t = i.threads.find((t) => Option.contains(titleOf(t), title));
    if (t !== undefined) {
      threaded.push(f.finding.id);
      // A thread this end opened, or replied in already, is done.
      if (ours(t)) continue;
      if (t.resolved && i.newest)
        steps.push({ kind: "reopen", finding: f.finding.id, thread: t.id });
      steps.push({
        kind: "reply",
        finding: f.finding.id,
        commentId: t.commentId,
        body: marked(stillHolds(f, short)),
      });
      continue;
    }
    // A finding about the whole PR goes on its first file; with none, it has no thread.
    const path = Option.orElse(f.finding.file, () => i.firstFile);
    if (Option.isNone(path)) continue;
    comments.push({
      path: path.value,
      line: Option.isSome(f.finding.file) ? f.finding.line : Option.none(),
      body: marked(threadBody(f, short)),
    });
  }
  if (!i.posted && (!judged || holding.length > 0)) {
    steps.push({
      kind: "review",
      head: r.headSha,
      verdict: holding.some((f) => f.sent_back) ? "REQUEST_CHANGES" : "COMMENT",
      body: marked(`${reviewBody(i.mention, i.repo, i.number, r)}\n\n${REVIEW_MARKS[0]}`),
      comments,
    });
  }
  if (i.newest) {
    // What no longer holds: the review found it fixed, or took the author's answer.
    for (const t of clears(
      r,
      i.threads.map((t) => ({ ...t, body: t.bodies[0] ?? "" })),
    )) {
      if (!ours(t))
        steps.push({
          kind: "clear",
          commentId: t.commentId,
          body: marked(`Cleared by the review of \`${short}\`.\n\n${REPLY_MARK}`),
        });
      steps.push({ kind: "resolve", thread: t.id });
    }
    if (dismisses(r))
      steps.push({
        kind: "dismiss",
        message: `Nothing it asked for holds since the review of \`${short}\`.`,
      });
  }
  // Whom it asks, less who already answered it.
  const answered = Option.map(r.answeredBy, (a) => a.toLowerCase());
  const asked = r.asked.filter((l) => !Option.contains(answered, l.toLowerCase()));
  if (asked.length > 0) steps.push({ kind: "request", asked });
  return { steps, threaded };
};
