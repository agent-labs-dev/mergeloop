// What the post of a concluded review writes to GitHub, as the Rust's `post` and `publish`
// (`crates/mergepatrol/src/review.rs`) write it, built as a plan of steps from the review's end
// and what GitHub shows now; the worker sends the steps in order. Pure: it reads and writes
// nothing.
//
// Once: every comment it writes ends in the mark of its review and its end (`postMark`). A plan
// built again after a post was cut short leaves out what that end already wrote: a thread it
// opened, and a reply it made anywhere in a thread (a person may have replied after it). Only
// MergeLoop's own comments are read for its marks, a mark counts only at a comment's end, and a
// thread is about one of its findings only where MergeLoop started it.
// Every body is fitted to what GitHub takes before its marks go on, so no cut loses them.
//
// Unlike the Rust, on purpose: a review that did not judge (its error set, whatever its status
// says since) clears no thread and dismisses nothing; the post of a review that is no longer the
// PR's newest writes nothing; a finding about the whole PR on a PR with no files goes into the
// review's body; and once a person answered the review, no one is asked for theirs.
import { type PrNumber, type RepoName, Review } from "@mergeloop/core";
import { COMMENT_CHARS, fitBefore, type ThreadComment, type Verdict } from "@mergeloop/github";
import type { ReviewRecord } from "@mergeloop/store";
import * as Option from "effect/Option";
import { clears, dismisses, held } from "./Decide.ts";
import { REVIEW_MARKS } from "./Pass.ts";
import { reviewBody } from "./ReviewBody.ts";
import { MARK, REPLY_MARK, stillHolds, threadBody } from "./ThreadText.ts";

/** The mark of review `review`'s end `end` on every comment its post writes. */
export const postMark = (review: number, end: number): string =>
  `<!-- mergeloop-post ${review}:${end} -->`;

/** Whether `body` ends in `mark`, past whitespace GitHub may leave after it. */
export const endsInMark = (body: string, mark: string): boolean => body.trimEnd().endsWith(mark);

/** A comment in a thread: its text, and whether MergeLoop wrote it. */
export interface PostComment {
  readonly body: string;
  readonly ours: boolean;
}

/** A thread of MergeLoop's on the PR, as the plan reads it. */
export interface PostThread {
  /** Its GraphQL id, to resolve or reopen it by. */
  readonly id: string;
  readonly resolved: boolean;
  /** The comment that starts it, to reply to. */
  readonly commentId: number;
  /** Its comments, its first first. */
  readonly comments: ReadonlyArray<PostComment>;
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
    | "status"
  >;
  /** The end the post is owed for, as `postsDue` lists it. */
  readonly end: number;
  readonly repo: RepoName;
  readonly number: PrNumber;
  /** How the summary calls the App into a thread: `@` and its login. */
  readonly mention: string;
  /** MergeLoop's threads on the PR now. */
  readonly threads: ReadonlyArray<PostThread>;
  /** Whether this end's review is on GitHub already: a review of MergeLoop's ending in its mark. */
  readonly posted: boolean;
  /** Whether the review is the PR's newest: the post of one that is not writes nothing. */
  readonly newest: boolean;
  /** The PR's first file, where a finding about the whole PR goes. */
  readonly firstFile: Option.Option<string>;
}

/** Whether MergeLoop started the thread: only then is it about one of its findings. */
export const started = (t: PostThread) => t.comments[0]?.ours === true;

/** The finding title a thread is about: none where MergeLoop did not start it. */
const titleOf = (t: PostThread) =>
  started(t) ? Review.findingTitle(t.comments[0]?.body ?? "") : Option.none();

/** The thread among `threads` about `f`'s title, if any. */
const threadOf = (f: Review.Judged, threads: ReadonlyArray<PostThread>) => {
  const title = Review.threadTitle(f.finding.title);
  return threads.find((t) => Option.contains(titleOf(t), title));
};

/** The ids of the findings among `findings` that have a thread among `threads`. */
export const threadedAmong = (
  findings: ReadonlyArray<Review.Judged>,
  threads: ReadonlyArray<PostThread>,
): ReadonlyArray<string> =>
  findings.filter((f) => threadOf(f, threads) !== undefined).map((f) => f.finding.id);

/**
 * The mark of which of a review's findings its review opened a thread for, on their lines: each
 * by its place in the review's findings. It goes just before the review's own mark, at the end of
 * the lines MergeLoop writes last, so a replay reads what that review opened off GitHub.
 */
export const openedMark = (places: ReadonlyArray<number>): string =>
  places.length === 0
    ? "<!-- mergeloop-opened -->"
    : `<!-- mergeloop-opened ${places.join(",")} -->`;

/** The places an `openedMark` lists, read strictly: none where `line` is not one. */
export const readOpened = (line: string): Option.Option<ReadonlyArray<number>> => {
  const m = /^<!-- mergeloop-opened(?: (\d{1,6}(?:,\d{1,6})*))? -->$/.exec(line);
  if (m === null) return Option.none();
  return Option.some(m[1] === undefined ? [] : m[1].split(",").map(Number));
};

/**
 * The ids of the findings the plan's review opens a thread for: held, with no thread among
 * `i.threads`, and on a file (its own, or the PR's first).
 */
export const opening = (i: PostInput): ReadonlyArray<string> =>
  held(i.review.findings)
    .filter(
      (f) =>
        threadOf(f, i.threads) === undefined &&
        Option.isSome(Option.orElse(f.finding.file, () => i.firstFile)),
    )
    .map((f) => f.finding.id);

const chars = (s: string) => [...s].length;

/** `text` less `end`, the marks it ends in. */
const without = (text: string, end: string) =>
  text.endsWith(end) ? text.slice(0, text.length - end.length) : text;

/** The mark a finding's thread text ends in. */
const findingMark = (f: Review.Judged) => `\n\n${MARK}${Review.threadTitle(f.finding.title)} -->`;

/** Where a finding about the whole PR goes in the review's body, as the sender's fallback puts one. */
const WHOLE_PR = "\n\n**`the whole PR`**\n";

/**
 * The review's body: `summary`, then each finding about the whole PR, then `tail`, its marks.
 * The findings come first: room is kept for each one's title, then each goes in whole while room
 * is left, and the summary takes what remains, cut at its end.
 */
const reviewText = (
  summary: string,
  folded: ReadonlyArray<{ readonly whole: string; readonly title: string }>,
  tail: string,
): string => {
  const room = COMMENT_CHARS - chars(tail);
  let used = 0;
  const parts: Array<string> = [];
  for (const p of folded) {
    if (used + chars(p.title) > room) break;
    parts.push(p.title);
    used += chars(p.title);
  }
  for (const [n, p] of folded.slice(0, parts.length).entries()) {
    const more = chars(p.whole) - chars(p.title);
    if (used + more <= room) {
      parts[n] = p.whole;
      used += more;
    }
  }
  return fitBefore(summary, `${parts.join("")}${tail}`);
};

/**
 * The steps of the post of `i.review`'s end `i.end`: what the Rust's `post` writes, less what
 * this end wrote already. None for a review that is no longer the PR's newest.
 */
export const planPost = (i: PostInput): ReadonlyArray<PostStep> => {
  if (!i.newest) return [];
  const r = i.review;
  const mark = postMark(r.id, i.end);
  // `text` ends in `end`, its own marks: the rest is fitted, then `end` and this end's mark go on.
  const marked = (text: string, end: string) => fitBefore(without(text, end), `${end}\n${mark}`);
  const wrote = (t: PostThread) => t.comments.some((c) => c.ours && endsInMark(c.body, mark));
  const short = r.headSha.slice(0, 7);
  const judged = Option.isNone(r.error);
  // A person's answer that approved it settles every finding: nothing of it holds the PR, though
  // its findings still say what was asked or sent back.
  const holding = Option.isSome(r.answeredBy) && r.status === "approved" ? [] : held(r.findings);
  const steps: Array<PostStep> = [];
  const comments: Array<ThreadComment> = [];
  const folded: Array<{ readonly whole: string; readonly title: string }> = [];
  const opened: Array<number> = [];
  for (const f of holding) {
    const t = threadOf(f, i.threads);
    if (t !== undefined) {
      // A thread this end opened, or replied in already, is done.
      if (wrote(t)) continue;
      if (t.resolved) steps.push({ kind: "reopen", finding: f.finding.id, thread: t.id });
      steps.push({
        kind: "reply",
        finding: f.finding.id,
        commentId: t.commentId,
        body: marked(stillHolds(f, short), `\n\n${REPLY_MARK}`),
      });
      continue;
    }
    // A finding about the whole PR goes on its first file; with none, in the review's body,
    // without its marks: the body carries the review's, at its end.
    const path = Option.orElse(f.finding.file, () => i.firstFile);
    if (Option.isNone(path))
      folded.push({
        whole: `${WHOLE_PR}${without(threadBody(f, short), findingMark(f))}`,
        title: `${WHOLE_PR}**${Review.clip(f.finding.title, Review.TITLE_CHARS)}**: too long to show here with the rest; the PR's review in MergeLoop shows it whole.`,
      });
    else {
      opened.push(r.findings.indexOf(f));
      comments.push({
        path: path.value,
        line: Option.isSome(f.finding.file) ? f.finding.line : Option.none(),
        body: marked(threadBody(f, short), findingMark(f)),
      });
    }
  }
  if (!i.posted && (!judged || holding.length > 0))
    steps.push({
      kind: "review",
      head: r.headSha,
      verdict: holding.some((f) => f.sent_back) ? "REQUEST_CHANGES" : "COMMENT",
      body: reviewText(
        reviewBody(i.mention, i.repo, i.number, r, folded.length > 0),
        folded,
        `\n\n${openedMark(opened)}\n${REVIEW_MARKS[0]}\n${mark}`,
      ),
      comments,
    });
  // What no longer holds: the review found it fixed, or took the author's answer.
  for (const t of clears(
    r,
    i.threads.filter(started).map((t) => ({ ...t, body: t.comments[0]?.body ?? "" })),
  )) {
    if (!wrote(t))
      steps.push({
        kind: "clear",
        commentId: t.commentId,
        body: fitBefore(`Cleared by the review of \`${short}\`.`, `\n\n${REPLY_MARK}\n${mark}`),
      });
    steps.push({ kind: "resolve", thread: t.id });
  }
  if (dismisses(r))
    steps.push({
      kind: "dismiss",
      message: `Nothing it asked for holds since the review of \`${short}\`.`,
    });
  // Whom it asks, unless a person answered it: the answer settles it.
  if (Option.isNone(r.answeredBy) && r.asked.length > 0)
    steps.push({ kind: "request", asked: r.asked });
  return steps;
};
