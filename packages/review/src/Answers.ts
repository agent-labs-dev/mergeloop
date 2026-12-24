// The reply an answer to a question owes in its finding's thread, sent in the posts step after the
// reviews' posts, under the same wake's requests: the Rust's `answer_in_thread`, owed until sent.
//
// - Read first: the review is still the PR's latest, at the PR's head, made for the branch the PR
//   merges into, and the PR is told to merge. Otherwise the reply is dropped, no thread read or
//   written: an answer about an earlier head, or another branch, says nothing in a thread the
//   review now on the PR shares.
// - Once: the reply ends in the mark of its question (`answerMark`), and one of MergeLoop's
//   comments in the thread ending in it is the reply sent, so a try cut short is never sent twice.
// - The thread is resolved only where this question's answer withdrew the finding.
// - GitHub failing leaves it owed, next tried as a post is (`nextTry`), and given up past the
//   post's bound (`POST_OWED_MS`) from when it was owed. A rate limit, or the calls' budget spent,
//   stops the step, saying when it lifts.
// - Sent, dropped or given up, it is settled with one line on the PR's activity (`answerKey`), in
//   one commit.
//
// Differs from the Rust on purpose: the reply is owed until it is sent, dropped or given up, and
// it is sent only for the PR's latest review at the PR's head.
import { type PrNumber, Review, ReviewStatus } from "@mergeloop/core";
import { type CommentedThread, GitHubNotFound, isGitHubError } from "@mergeloop/github";
import type { EndSaid, QuestionReplyDue, ReviewStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { answerKey } from "./Keys.ts";
import { endsInMark } from "./Post.ts";
import type { PostReads } from "./Posting.ts";
import { nextTry, POST_OWED_MS, POST_RETRY_MS } from "./Sending.ts";
import { answerBody } from "./ThreadText.ts";
import { type Limit, limitOf, said } from "./Worker.ts";

/** The mark an answer's reply ends in: the question's, within its review. */
export const answerMark = (review: number, question: string): string =>
  `<!-- mergeloop-answer ${review}:${question} -->`;

export interface AnswerSends {
  readonly store: Pick<ReviewStore["Service"], "questionReplyTried" | "review" | "latestReview">;
  readonly reads: Pick<PostReads, "pull" | "told" | "pullHead" | "threads">;
  readonly reply: (pr: PrNumber, commentId: number, body: string) => Effect.Effect<void, unknown>;
  readonly resolve: (thread: string, resolved: boolean) => Effect.Effect<void, unknown>;
  /**
   * The reply settled, `said` on the PR's activity (none where its review is gone), in one
   * commit: whether it was owed.
   */
  readonly settle: (
    due: QuestionReplyDue,
    said: EndSaid | undefined,
    now: number,
  ) => Effect.Effect<boolean, unknown>;
}

/** What a reply owed came to in a pass. */
export type AnswerOutcome =
  /** Sent, dropped or given up: settled, said once. `withdrew`: its answer withdrew the finding. */
  | {
      readonly kind: "answer sent" | "answer dropped" | "answer given up";
      readonly review: number;
      readonly question: string;
      readonly withdrew: boolean;
    }
  /** Not owed now: another pass settled it. */
  | { readonly kind: "answer not owed"; readonly review: number; readonly question: string }
  /** Not yet due: its next try. */
  | {
      readonly kind: "waiting";
      readonly review: number;
      readonly question: string;
      readonly until: number;
    }
  /** GitHub failed: owed still; its next try. */
  | {
      readonly kind: "left owed";
      readonly review: number;
      readonly question: string;
      readonly why: string;
      readonly next: number;
    }
  /** The store failed: owed still; tried again a minute on. */
  | {
      readonly kind: "failed";
      readonly review: number;
      readonly question: string;
      readonly why: string;
      readonly next: number;
    }
  /** GitHub's rate limit, or the wake's request budget spent: owed still; the step stops. */
  | {
      readonly kind: "limited";
      readonly review: number;
      readonly question: string;
      readonly by: Limit["by"];
      readonly until: Option.Option<number>;
    };

/** Where an answer's reply goes, or why it goes nowhere. */
type Target =
  | {
      readonly kind: "send";
      readonly pr: PrNumber;
      readonly finding: string;
      readonly thread: CommentedThread;
      readonly answer: { readonly ok: string } | { readonly err: string };
    }
  | {
      readonly kind: "drop";
      readonly pr: PrNumber | undefined;
      readonly finding: string;
      readonly why: string;
    };

/** The thread MergeLoop started about the finding titled `title`, among `threads`. */
const threadAbout = (title: string, threads: ReadonlyArray<CommentedThread>) =>
  threads.find((t) => {
    const first = t.comments[0];
    return (
      first?.ours === true &&
      Option.contains(Review.findingTitle(first.body), Review.threadTitle(title))
    );
  });

/**
 * The posts step: what is owed read once (`owedDue`), the reviews' posts sent first, then the
 * answers' replies, unless a post's result carries a limit: one it met, or one that held it when
 * it was given up or found not owed.
 */
export const postsThenAnswers =
  <P extends { readonly kind: string; readonly limited?: unknown }, R, Q, A>(
    owedDue: Effect.Effect<{ readonly posts: R; readonly replies: Q }, unknown>,
    posts: (now: number, owed: R) => Effect.Effect<ReadonlyArray<P>, unknown>,
    answers: (now: number, owed: Q) => Effect.Effect<ReadonlyArray<A>, unknown>,
  ) =>
  (now: number): Effect.Effect<ReadonlyArray<P | A>, unknown> =>
    Effect.gen(function* () {
      const owed = yield* owedDue;
      const sent = yield* posts(now, owed.posts);
      if (sent.some((s) => s.kind === "limited" || s.limited !== undefined)) return sent;
      return [...sent, ...(yield* answers(now, owed.replies))];
    });

/** The replies answers owe, `owed` as the posts step read them, each sent, settled or left. */
export const sendAnswers =
  (d: AnswerSends) =>
  (
    now: number,
    owed: ReadonlyArray<QuestionReplyDue>,
  ): Effect.Effect<ReadonlyArray<AnswerOutcome>, unknown> =>
    Effect.gen(function* () {
      const out: Array<AnswerOutcome> = [];
      for (const due of owed) {
        const { review, question, withdrew } = due;
        const until = due.triedAt === undefined ? now : nextTry(due.owedAt, due.triedAt);
        if (now < until) {
          out.push({ kind: "waiting", review, question, until });
          continue;
        }
        const settled = (
          kind: "answer sent" | "answer dropped" | "answer given up",
          pr: PrNumber | undefined,
          message: string,
        ) =>
          Effect.gen(function* () {
            const line: EndSaid | undefined =
              pr === undefined
                ? undefined
                : {
                    pr,
                    kind: "review-answered",
                    message,
                    key: answerKey(review, question),
                  };
            const done = yield* Effect.result(d.settle(due, line, now));
            if (done._tag === "Failure")
              return {
                kind: "failed",
                review,
                question,
                why: said(done.failure),
                next: now + POST_RETRY_MS,
              } as const;
            return done.success
              ? ({ kind, review, question, withdrew } as const)
              : ({ kind: "answer not owed", review, question } as const);
          });
        // Past its bound from when it was owed: given up, nothing asked of GitHub.
        if (now - due.owedAt > POST_OWED_MS) {
          const found = yield* Effect.result(d.store.review(review));
          if (found._tag === "Failure") {
            out.push(storeFailed(due, now, found.failure));
            continue;
          }
          out.push(
            yield* settled(
              "answer given up",
              Option.getOrUndefined(found.success)?.number,
              `the answer to ${question} was not posted: it was owed past ${POST_OWED_MS / 3_600_000} hours`,
            ),
          );
          continue;
        }
        const read = yield* Effect.result(target(d, due));
        if (read._tag === "Failure") {
          const limit = limitOf(read.failure);
          if (Option.isSome(limit)) {
            out.push({
              kind: "limited",
              review,
              question,
              by: limit.value.by,
              until: limit.value.until,
            });
            break;
          }
          out.push(
            isGitHubError(read.failure)
              ? yield* leftOwed(d, due, now, said(read.failure))
              : storeFailed(due, now, read.failure),
          );
          continue;
        }
        const t = read.success;
        if (t.kind === "drop") {
          out.push(
            yield* settled(
              "answer dropped",
              t.pr,
              `the answer about ${t.finding} was not posted: ${t.why}`,
            ),
          );
          continue;
        }
        const mark = answerMark(review, question);
        const sent = Effect.gen(function* () {
          if (!t.thread.comments.some((c) => c.ours && endsInMark(c.body, mark)))
            yield* d.reply(t.pr, t.thread.commentId, `${answerBody(t.answer, withdrew)}\n${mark}`);
          if (withdrew && !t.thread.resolved) yield* d.resolve(t.thread.id, true);
        });
        const wrote = yield* Effect.result(sent);
        if (wrote._tag === "Failure") {
          const limit = limitOf(wrote.failure);
          if (Option.isSome(limit)) {
            out.push({
              kind: "limited",
              review,
              question,
              by: limit.value.by,
              until: limit.value.until,
            });
            break;
          }
          out.push(yield* leftOwed(d, due, now, said(wrote.failure)));
          continue;
        }
        out.push(
          yield* settled(
            "answer sent",
            t.pr,
            withdrew
              ? `answered about ${t.finding} in its thread, and withdrew it`
              : `answered about ${t.finding} in its thread`,
          ),
        );
      }
      return out;
    });

/** The store failed on reply `due` at `now`: owed still, tried again a minute on, nothing kept. */
const storeFailed = (due: QuestionReplyDue, now: number, e: unknown) =>
  ({
    kind: "failed",
    review: due.review,
    question: due.question,
    why: said(e),
    next: now + POST_RETRY_MS,
  }) as const;

/** Tried and left owed at `now`: next tried as a post is. */
const leftOwed = (d: AnswerSends, due: QuestionReplyDue, now: number, why: string) =>
  Effect.gen(function* () {
    const kept = yield* Effect.result(d.store.questionReplyTried(due.review, due.question, now));
    if (kept._tag === "Failure")
      return {
        kind: "failed",
        review: due.review,
        question: due.question,
        why: said(kept.failure),
        next: now + POST_RETRY_MS,
      } as const;
    return {
      kind: "left owed",
      review: due.review,
      question: due.question,
      why,
      next: nextTry(due.owedAt, now),
    } as const;
  });

/** Where reply `due` goes: its review's thread, read as it is now, or why nowhere. */
const target = (d: AnswerSends, due: QuestionReplyDue): Effect.Effect<Target, unknown> =>
  Effect.gen(function* () {
    const found = yield* d.store.review(due.review);
    if (Option.isNone(found))
      return {
        kind: "drop",
        pr: undefined,
        finding: due.question,
        why: "its review is gone",
      } as const;
    const r = found.value;
    const q = r.questions.find((x) => x.id === due.question);
    const finding = q?.finding ?? due.question;
    const drop = (why: string) => ({ kind: "drop", pr: r.number, finding, why }) as const;
    if (q === undefined) return drop("its question is gone");
    const answer = Option.isSome(q.answer)
      ? { ok: q.answer.value }
      : Option.isSome(q.error)
        ? { err: q.error.value }
        : undefined;
    if (answer === undefined) return drop("it has no answer");
    // The store first: a reply of a review no longer the PR's latest asks GitHub nothing.
    const latest = yield* d.store.latestReview(r.number);
    if (!Option.exists(latest, (l) => l.id === r.id))
      return drop("a newer review of the PR took its review's place");
    const pull = yield* d.reads.pull(r.number);
    // A fork's pull ref GitHub no longer has: the head it gave for the PR.
    const head = pull.fork
      ? yield* Effect.catch(d.reads.pullHead(r.number), (e) =>
          e instanceof GitHubNotFound && e.pr === undefined
            ? Effect.succeed(pull.head)
            : Effect.fail(e),
        )
      : pull.head;
    if (r.headSha !== head) return drop("the PR moved on from its review's head");
    if (!ReviewStatus.answersFor(r, pull.trunk))
      return drop("the PR merges into another branch than its review was made for");
    if (!(yield* d.reads.told(r.number, pull)).requested)
      return drop("its PR is no longer in the queue");
    const f = r.findings.find((x) => x.finding.id === finding);
    const thread =
      f === undefined ? undefined : threadAbout(f.finding.title, yield* d.reads.threads(r.number));
    if (thread === undefined) return drop("its finding has no thread");
    return { kind: "send", pr: r.number, finding, thread, answer } as const;
  });
