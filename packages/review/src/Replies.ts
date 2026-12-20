// A person's word in the review's threads, taken in the review's pass: the Rust's `heard` for a
// thread (`crates/web/src/pr_reply.rs`: `heard`, `in_threads`, `read`, `every_ask_answered`,
// `answered`, `settle`). The kept reply is only the signal: what a thread says is what GitHub
// says now, read once per PR however many replies came.
//
// - Only a review that asks a human (`asks`) is answered by its threads, each only where its
//   post marked the finding threaded, and a thread counts only where the App wrote its first
//   comment (`threadsMarked`). A review with nothing to answer, a PR not told to merge, or
//   replies by no one who may write, is taken and dropped.
// - In a thread of an asked finding: resolved, it is fine as it is, by whoever resolved it; open,
//   its last reply asks for that change, unless it carries MergeLoop's reply mark or mentions the
//   App (a question for the agent: not taken here).
// - Kept only from those who may write to the repo, asked once per login a wake, in any case.
//   A change asked for by the PR's own author is theirs to make: not an answer.
// - Every ask answered, the review is answered: `changes` where a change is asked for or anything
//   it sent back is still owed, else `approved`, by the last who answered.
// - The replies of the other kinds (a review of the PR, something said) are taken and dropped:
//   nothing here answers by them.
// - What a person wrote is kept plain: a note without control or bidirectional characters, cut
//   to `ANSWER_NOTE_CHARS` and trimmed before and after; a login kept only as GitHub makes them
//   (`isLogin` of `@mergeloop/github`).
//
// A PR's replies are cleared once taken, at the generations read, and a PR GitHub has none of is
// dropped. A limit stops the step there, its replies kept for the wake after it; any other
// failure keeps that PR's for a later pass.
import { type PrNumber, Review, Str } from "@mergeloop/core";
import { GitHubNotFound, isLogin, type ReviewThread } from "@mergeloop/github";
import type { KeptReply, ReviewAnswers, ReviewRecord, ReviewStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { limitOf, type PullNow, RETRY_AFTER_MS, said, type Told } from "./Worker.ts";

/** The most PRs whose replies one pass takes. */
export const REPLY_PRS_PER_PASS = 10;

/** The longest note a thread's answer keeps, in characters: as the door keeps a review's. */
export const ANSWER_NOTE_CHARS = 4_000;

/** What the step reads and writes. */
export interface RepliesDeps {
  /** The PRs with replies kept, the earliest heard first, at most `limit`. */
  readonly replied: (limit: number) => Effect.Effect<ReadonlyArray<PrNumber>, unknown>;
  readonly replies: (pr: PrNumber) => Effect.Effect<ReadonlyArray<KeptReply>, unknown>;
  readonly clear: (taken: ReadonlyArray<KeptReply>) => Effect.Effect<number, unknown>;
  readonly store: Pick<ReviewStore["Service"], "latestReview" | "answerReview">;
  /** The PR now, and its author's login. */
  readonly pull: (
    pr: PrNumber,
  ) => Effect.Effect<{ readonly now: PullNow; readonly author: Option.Option<string> }, unknown>;
  readonly told: (pr: PrNumber, now: PullNow) => Effect.Effect<Told, unknown>;
  /** MergeLoop's threads on the PR, as GitHub has them now. */
  readonly threads: (pr: PrNumber) => Effect.Effect<ReadonlyArray<ReviewThread>, unknown>;
  readonly canWrite: (login: string) => Effect.Effect<boolean, unknown>;
  /** How the App is called into a thread: `@<slug>`. */
  readonly mention: Effect.Effect<string, unknown>;
}

/** What the step came to for one PR. */
export type ReplyOutcome =
  | { readonly kind: "answered"; readonly pr: PrNumber; readonly status: "approved" | "changes" }
  /** Taken, with nothing to answer: why. */
  | { readonly kind: "dropped"; readonly pr: PrNumber; readonly why: string }
  /** Taken: its threads read, an ask still unanswered. */
  | { readonly kind: "unanswered"; readonly pr: PrNumber }
  | { readonly kind: "limited"; readonly pr: PrNumber; readonly until: Option.Option<number> }
  /** Kept, for a pass at `next`. */
  | { readonly kind: "failed"; readonly pr: PrNumber; readonly next: number };

/** Whether `c` is a control character but a tab or a new line, or a bidirectional mark. */
const unplain = (c: string): boolean => {
  const n = c.codePointAt(0) ?? 0;
  return (
    (n <= 0x1f && n !== 0x09 && n !== 0x0a) ||
    (n >= 0x7f && n <= 0x9f) ||
    n === 0x061c ||
    n === 0x200e ||
    n === 0x200f ||
    (n >= 0x202a && n <= 0x202e) ||
    (n >= 0x2066 && n <= 0x2069)
  );
};

/** `text` without control or bidirectional characters, but tabs and new lines, cut to `max`. */
export const plain = (text: string, max: number): string =>
  [...text]
    .filter((c) => !unplain(c))
    .slice(0, max)
    .join("");

/** Whether `body` mentions `mention`, an `@login`, as GitHub would: whole, in any case. */
export const mentions = (body: string, mention: string): boolean => {
  const [b, m] = [body.toLowerCase(), mention.toLowerCase()];
  const word = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}_-]/u.test(c);
  for (let at = b.indexOf(m); at !== -1; at = b.indexOf(m, at + 1)) {
    const before = [...b.slice(0, at)].at(-1);
    const after = [...b.slice(at + m.length)][0];
    if (!word(before) && !word(after)) return true;
  }
  return false;
};

/** An ask's answer in its thread, and who gave it. */
export interface ThreadAnswer {
  readonly finding: string;
  readonly answer: Review.Answer;
  readonly by: string;
}

/**
 * The Rust's `read`, for answers: each asked finding's thread as GitHub has it now. Only a finding
 * the review's post has marked threaded is answered by a thread: until then its thread, if any,
 * is an earlier review's, and a finding folded into the review's body has none.
 */
export const threadAnswers = (
  review: ReviewRecord,
  threads: ReadonlyArray<ReviewThread>,
  mention: string,
): Array<ThreadAnswer> =>
  review.findings
    .filter((f) => (f.asked || f.sent_back) && f.threaded)
    .flatMap((f): Array<ThreadAnswer> => {
      const title = Review.threadTitle(f.finding.title);
      const t = threads.find((t) => Option.getOrUndefined(Review.findingTitle(t.body)) === title);
      if (t === undefined) return [];
      const finding = f.finding.id;
      if (t.resolved)
        return f.asked && Option.isSome(t.resolvedBy)
          ? [{ finding, answer: { call: "fine" }, by: t.resolvedBy.value }]
          : [];
      if (Option.isNone(t.reply)) return [];
      const { login, body } = t.reply.value;
      if (login === "" || Review.REPLY_MARKS.some((m) => body.includes(m))) return [];
      if (mentions(body, mention) || !f.asked) return [];
      const note = Str.trim(plain(Str.trim(body), ANSWER_NOTE_CHARS));
      return [{ finding, answer: { call: "change", note }, by: login }];
    });

/** Whether each of the review's asks has an answer; a review that asks nothing has none. */
export const everyAskAnswered = (review: ReviewRecord, answers: Review.Answers): boolean => {
  const asks = review.findings.filter((f) => f.asked);
  return asks.length > 0 && asks.every((f) => answers.has(f.finding.id));
};

/** The review so answered: `changes` while a change is asked or anything sent back is owed. */
export const answered = (
  review: ReviewRecord,
  answers: Review.Answers,
  by: string,
): ReviewAnswers => {
  const changes = [...answers.values()].some((a) => a.call === "change");
  const owed = review.findings.some((f) => f.sent_back);
  return { answers, by, note: "", status: changes || owed ? "changes" : "approved" };
};

const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The step, for one wake: who may write is asked of GitHub once per login in it. */
export const replies = (d: RepliesDeps) => {
  const writers = new Map<string, boolean>();
  const may = (login: string) =>
    Effect.suspend(() => {
      if (!isLogin(login)) return Effect.succeed(false);
      const key = login.toLowerCase();
      const known = writers.get(key);
      return known !== undefined
        ? Effect.succeed(known)
        : Effect.tap(d.canWrite(login), (w) => Effect.sync(() => writers.set(key, w)));
    });

  const onePr = (pr: PrNumber, kept: ReadonlyArray<KeptReply>, now: number) =>
    Effect.gen(function* () {
      const drop = (why: string) =>
        Effect.as(d.clear(kept), { kind: "dropped", pr, why } as ReplyOutcome);
      const latest = yield* d.store.latestReview(pr);
      if (Option.isNone(latest)) return yield* drop("no review");
      const review = latest.value;
      if (review.status !== "asks") return yield* drop("asks no one");
      const inThreads = kept.filter((k) => k.fact.kind === "thread");
      if (inThreads.length === 0) return yield* drop("no thread replied in");
      // A stranger's word costs its writer check alone.
      let writer = false;
      for (const k of inThreads) {
        writer = yield* may(k.fact.by);
        if (writer) break;
      }
      if (!writer) return yield* drop("by no one who may write");
      const { now: read, author } = yield* d.pull(pr);
      if (!(yield* d.told(pr, read)).requested) return yield* drop("not told to merge");
      const found = threadAnswers(review, yield* d.threads(pr), yield* d.mention);
      const answers = new Map<string, Review.Answer>();
      let last = "";
      for (const a of found) {
        const own = a.answer.call === "change" && Option.exists(author, (l) => sameLogin(l, a.by));
        if (own || !(yield* may(a.by))) continue;
        answers.set(a.finding, a.answer);
        last = a.by;
      }
      if (!everyAskAnswered(review, answers))
        return yield* Effect.as(d.clear(kept), { kind: "unanswered", pr } as ReplyOutcome);
      const answer = answered(review, answers, last);
      const done = yield* d.store.answerReview(review.id, answer, now);
      yield* d.clear(kept);
      if (!done) return { kind: "dropped", pr, why: "answered already" } as ReplyOutcome;
      yield* Effect.logInfo("the agent's review is answered on GitHub").pipe(
        Effect.annotateLogs({ pr, review: review.id, by: last, status: answer.status }),
      );
      return { kind: "answered", pr, status: answer.status } as ReplyOutcome;
    });

  return (now: number): Effect.Effect<ReadonlyArray<ReplyOutcome>, unknown> =>
    Effect.gen(function* () {
      const out: Array<ReplyOutcome> = [];
      for (const pr of yield* d.replied(REPLY_PRS_PER_PASS)) {
        const r = yield* Effect.result(
          Effect.flatMap(d.replies(pr), (kept) =>
            onePr(pr, kept, now).pipe(
              // GitHub has no such PR: nothing of it will be answered.
              Effect.catchIf(
                (e) => e instanceof GitHubNotFound && e.pr === pr,
                () =>
                  Effect.as(d.clear(kept), {
                    kind: "dropped",
                    pr,
                    why: "no such PR",
                  } as ReplyOutcome),
              ),
            ),
          ),
        );
        if (r._tag === "Success") {
          out.push(r.success);
          continue;
        }
        const limit = limitOf(r.failure);
        if (Option.isSome(limit)) {
          out.push({ kind: "limited", pr, until: limit.value.until });
          break;
        }
        yield* Effect.logWarning("a reply to the review could not be taken: tried again").pipe(
          Effect.annotateLogs({ pr, why: said(r.failure) }),
        );
        out.push({ kind: "failed", pr, next: now + RETRY_AFTER_MS });
      }
      return out;
    });
};
