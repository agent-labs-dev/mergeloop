// The review's pass for one repo, every dep filled from the real services: GitHub's client (its
// reads in `Reads.ts`, its writes here), the repo's stores (`Wiring.ts`), and what the server
// hands in (the run's start, and what `Reads.ts` takes). `wake` runs it. Each pass builds its deps
// afresh, so nothing one pass read is read by another. Each send answers its failure as GitHub's
// client failed it: a refusal stays a refusal (the post skips a step GitHub refuses for good), a
// limit stays a limit. Not found names the PR only on the reads of the PR's own node (the PR, its
// threads): there the post gives up, the PR gone. A write's not found (a reply, a thread, a
// dismissal) names no PR: the post skips that step, the thread or comment gone. Nothing calls it
// yet.

import { Review } from "@mergeloop/core";
import type { GitHub, Reviewing } from "@mergeloop/github";
import type { PostDue, RepoStore, ReviewStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { postsThenAnswers, sendAnswers } from "./Answers.ts";
import { conclusion, pass } from "./Conclusion.ts";
import { endKey } from "./Keys.ts";
import { REVIEW_MARKS } from "./Pass.ts";
import { type QuestionDeps, questionTake } from "./Questions.ts";
import { type ReadsOf, reads } from "./Reads.ts";
import { type RepliesDeps, replies } from "./Replies.ts";
import { AGENT_ANSWERS } from "./ReviewBody.ts";
import { type PostSends, sendDue, sending } from "./Sending.ts";
import type { PassAnswer } from "./Wake.ts";
import { answerSettle, concluded, failed, postPass, settle } from "./Wiring.ts";
import { type WorkerDeps, worker } from "./Worker.ts";

/** The services, the server's inputs, and the stores, the pass is made from. */
export interface RunOf extends ReadsOf {
  readonly github: ReadsOf["github"] & Pick<GitHub["Service"], "dismissReviewsMarked">;
  readonly reviewing: ReadsOf["reviewing"] &
    Pick<
      Reviewing["Service"],
      | "reviewLines"
      | "replyInThread"
      | "resolveThread"
      | "requestReviewers"
      | "canWrite"
      | "comment"
    >;
  /** What the repo's object heard of people's replies, and its clear of those taken. */
  readonly heard: Pick<
    RepliesDeps,
    "replied" | "replies" | "clear" | "expire" | "stillReplied" | "pace" | "setPace"
  >;
  /** The App's bot's login, `<slug>[bot]`: the App is called into a thread as `@<slug>`. */
  readonly botLogin: Effect.Effect<string, unknown>;
  readonly place: WorkerDeps["place"];
  readonly store: ReviewStore["Service"];
  readonly repoStore: RepoStore["Service"];
  /** The run's start, as the server's port answers it (`StartAnswer`). */
  readonly start: WorkerDeps["start"];
  /** An answer's run's start, as the server's port answers it. */
  readonly answer: QuestionDeps["start"];
  /** Whether the agent answers questions: `AGENT_ANSWERS` unless given. */
  readonly agentAnswers?: boolean;
}

/** How the App is called into a thread: `@` and its slug, from its bot's login. */
export const mentionOf = (botLogin: string): string => `@${botLogin.replace(/\[bot\]$/, "")}`;

/** What the posts write on GitHub, over the client's own writes, and settle in the store. */
export const sends = (i: RunOf, read: ReturnType<typeof reads>): PostSends => ({
  ...read.posts,
  mention: Effect.map(i.botLogin, mentionOf),
  store: i.store,
  reviewLines: (pr, head, verdict, body, comments) =>
    i.reviewing.reviewLines(i.repo, pr, head, verdict, body, comments),
  reply: (pr, commentId, body) => i.reviewing.replyInThread(i.repo, pr, commentId, body),
  resolve: (thread, resolved) => i.reviewing.resolveThread(thread, resolved),
  request: (pr, asked) => i.reviewing.requestReviewers(i.repo, pr, asked),
  dismiss: (pr, message) => i.github.dismissReviewsMarked(i.repo, pr, REVIEW_MARKS, message),
  settle: settle(i.store, i.repoStore),
});

/** The replies' step for one wake over `i`: who may write is asked once in it per login. */
export const repliesOf = (i: RunOf) => {
  const read = reads(i);
  return replies({
    ...i.heard,
    repo: i.repo.toString(),
    store: i.store,
    pull: read.pullAuthor,
    told: read.told,
    threads: (n) => i.reviewing.threadsMarked(i.repo, n, Review.FINDING_MARKS),
    canWrite: (login) => i.reviewing.canWrite(i.repo, login),
    mention: Effect.map(i.botLogin, mentionOf),
    agentAnswers: i.agentAnswers ?? AGENT_ANSWERS,
    comment: (n, body) => i.reviewing.comment(i.repo, n, body),
    askedAt: (r) => i.repoStore.recordedAt(endKey(r.id, r.ends)),
  });
};

/**
 * The pass `wake` runs for the repo `i` names, its deps built afresh for each; the replies' step
 * once for the wake.
 */
export const reviewRun = (i: RunOf) => {
  // Whether the replies kept a question this pass, as the store's own answer to it says.
  let kept = false;
  const heard = repliesOf({
    ...i,
    store: {
      ...i.store,
      askQuestion: (...args) =>
        Effect.tap(i.store.askQuestion(...args), (asked) =>
          Effect.sync(() => {
            if (asked.kind === "asked") kept = true;
          }),
        ),
    },
  });
  return (now: number): Effect.Effect<PassAnswer, unknown> =>
    Effect.gen(function* () {
      kept = false;
      const read = reads(i);
      const w = worker({
        place: i.place,
        repo: i.repo.toString(),
        store: i.store,
        pull: read.pull,
        told: read.told,
        filesChanged: read.filesChanged,
        threads: read.threads,
        headOf: read.headOf,
        credential: read.credential,
        start: i.start,
        failed: failed(i.store, i.repoStore),
      });
      const c = conclusion({
        store: i.store,
        pull: read.pull,
        told: read.told,
        asked: read.asked,
        concluded: concluded(i.store, i.repoStore),
      });
      const send = sending(sends(i, read));
      const answers = sendAnswers({
        store: i.store,
        reads: read.posts,
        reply: (pr, commentId, body) => i.reviewing.replyInThread(i.repo, pr, commentId, body),
        resolve: (thread, resolved) => i.reviewing.resolveThread(thread, resolved),
        settle: answerSettle(i.store, i.repoStore),
      });
      // Whether a question is open, as the posts' one read of what is owed says, or as the replies
      // kept one this pass: none, no take.
      let questionOpen = false;
      const owed = Effect.tap(i.store.owedDue, (o) =>
        Effect.sync(() => {
          questionOpen = o.questionOpen;
        }),
      );
      const posts = postsThenAnswers(
        owed,
        (at, owed: ReadonlyArray<PostDue>) =>
          sendDue({ ...postPass(i.store, i.repoStore), postsDue: Effect.succeed(owed) }, send)(at),
        answers,
      );
      const question = questionTake({
        place: i.place,
        repo: i.repo.toString(),
        store: i.store,
        pull: read.pull,
        told: read.told,
        headOf: read.headOf,
        credential: read.credential,
        start: i.answer,
      });
      return yield* pass(w, c, posts, heard, (at) =>
        questionOpen || kept ? question(at) : Effect.succeed({ kind: "none" } as const),
      )(now);
    });
};
