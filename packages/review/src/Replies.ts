// A person's word on a PR the agent reviewed, taken in the review's pass: the Rust's `heard`
// (`crates/web/src/pr_reply.rs`: `heard`, `in_threads`, `read`, `every_ask_answered`, `answered`,
// `settle`, `nudge`). The kept reply is only the signal: what a thread says is what GitHub says
// now, read once per PR however many replies came.
//
// - Only a review that waits on a human (`asks`, `failed`) is answered or its PR told how, and
//   only while the PR is told to merge, into the branch the review was made for (or any, for one
//   from before the branch was kept). Every other is taken and dropped.
// - Where the agent answers questions (`agentAnswers`), a person who may write asks it one by
//   mentioning the App in the last reply of an open thread of a finding the review still holds,
//   asked or sent back, that no person answered: in a review that asks, or that sent something
//   back. The question is kept (`askQuestion`) unless it is the same one by the same person, or a
//   limit (`QUESTION_LIMITS`) is reached. A review the same threads settle as approved keeps none;
//   one they settle into changes still hears a question on a finding sent back. The store keeps
//   none whose review or finding, as it is then, takes no question.
// - A review of the PR at the head the agent reviewed, by someone who may write: an approval
//   answers each ask as fine, and releases a review that failed; a request for changes sends each
//   ask back, its body the note, and makes the review `changes`. The first that answers wins.
// - Its threads answer only a review that asks: each only where its post marked the finding
//   threaded, a thread counting only where the App wrote its first comment (`threadsMarked`).
//   Resolved, an ask is fine as it is, by whoever resolved it; open, its last reply asks for that
//   change, unless it carries MergeLoop's reply mark or mentions the App (a question for the
//   agent: not taken here). Every ask answered, the review is answered: `changes` where a change
//   is asked for or anything sent back is still owed, else `approved`, by the last who answered.
// - Kept only from those who may write to the repo, asked once per login a wake, in any case.
//   A change asked for in a thread by the PR's own author is theirs to make: not an answer.
// - Where nothing answered it, a review of another commit, by someone who may not write, or
//   something said tells the PR how to answer it: once for the review (`nudgeReview`), the fence
//   let go where the comment is not posted.
// - What a person wrote is kept plain: a note without control or bidirectional characters, cut
//   to `ANSWER_NOTE_CHARS` and trimmed before and after; a login kept only as GitHub makes them
//   (`isLogin` of `@mergeloop/github`); a commit shown only where it reads as one.
//
// A PR's replies are cleared once taken, at the generations read, and a PR GitHub has none of is
// dropped. A limit stops the step there, its replies kept for the wake after it; any other
// failure keeps that PR's for a later pass.
import { type PrNumber, Review, ReviewStatus, Str } from "@mergeloop/core";
import {
  AllowanceFloor,
  type Counter,
  GitHubNotFound,
  isBudgetExceeded,
  isFloored,
  isLogin,
  RequestCount,
  type ReviewThread,
  STANDING_REVIEWS_READ,
  THREAD_PAGES,
} from "@mergeloop/github";
import {
  FINDINGS_MAX,
  type KeptReply,
  MAX_REPLIES_PER_PR,
  type QuestionLimits,
  REPLIES_HOLD_MOST_MS,
  type Replied,
  type RepliedOrder,
  type RepliesPace,
  type ReviewAnswers,
  type ReviewRecord,
  type ReviewStore,
  takesQuestion,
} from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  BACKOFF_PRUNE_AT,
  backedOff,
  clamped,
  cooled,
  heldPrs,
  paceAt,
  REPLY_WINDOW_MS,
  released,
  soonest,
} from "./Pace.ts";
import { askTheAgent } from "./ReviewBody.ts";
import { limitOf, type PullNow, RETRY_AFTER_MS, said, type Told } from "./Worker.ts";

/** The most PRs whose replies one pass takes. */
export const REPLY_PRS_PER_PASS = 10;

/**
 * The most GitHub requests one PR's replies cost, each term bounded by a cap the code keeps:
 * whether a reviewer of the PR may write, for each whose review still stands
 * (`STANDING_REVIEWS_READ`) and for one whose review does not; whether each who replied in a
 * thread may (`MAX_REPLIES_PER_PR`), and each who answered in one (one a finding,
 * `FINDINGS_MAX`); its threads (`THREAD_PAGES` pages); the PR and its settings; its stack's
 * listing; the App's login; a token; one comment. Not bounded by a constant: a stack layer's
 * read, one each where the PR's own label is not there, and the transport's retries.
 */
export const REPLY_REQUESTS_PER_PR =
  STANDING_REVIEWS_READ + 1 + MAX_REPLIES_PER_PR + FINDINGS_MAX + THREAD_PAGES + 2 + 1 + 1 + 1 + 1;

/** Room past one PR's bound, for a few stack layers. */
export const REPLY_REQUESTS_MARGIN = 19;

/**
 * The most GitHub requests the step sends in one wake, of the wake's own: the heaviest PR's, so
 * one PR always has room, and the take after it its turn (`TAKE_RESERVE_REQUESTS`).
 */
export const REPLY_REQUESTS_PER_WAKE = REPLY_REQUESTS_PER_PR + REPLY_REQUESTS_MARGIN;

/** The requests of a wake the step never spends: the take's and its run's. */
export const TAKE_RESERVE_REQUESTS = 100;

/** The longest note a thread's answer keeps, in characters: as the door keeps a review's. */
export const ANSWER_NOTE_CHARS = 4_000;

/** What the step reads and writes. */
export interface RepliesDeps {
  /**
   * The PRs with replies kept, the earliest heard first, at most `limit`; in `order`, without the
   * PRs it holds, and those that overran after the rest (`Heard.replied`).
   */
  readonly replied: (
    limit: number,
    order?: RepliedOrder,
  ) => Effect.Effect<ReadonlyArray<PrNumber>, unknown>;
  /** Which of `prs` still have replies kept. */
  readonly stillReplied: (
    prs: ReadonlyArray<PrNumber>,
  ) => Effect.Effect<ReadonlyArray<PrNumber>, unknown>;
  /** The step's pace, kept with the repo (`Pace.ts`). */
  readonly pace: Effect.Effect<RepliesPace | undefined, unknown>;
  readonly setPace: (pace: RepliesPace) => Effect.Effect<void, unknown>;
  /** The repo, as its warnings name it. */
  readonly repo: string;
  readonly replies: (pr: PrNumber) => Effect.Effect<ReadonlyArray<KeptReply>, unknown>;
  readonly clear: (taken: ReadonlyArray<KeptReply>) => Effect.Effect<number, unknown>;
  /** Drops the replies kept too long (`Heard.expireReplies`). */
  readonly expire: (now: number) => Effect.Effect<number, unknown>;
  readonly store: Pick<
    ReviewStore["Service"],
    "latestReview" | "answerReview" | "nudgeReview" | "releaseNudge" | "askQuestion"
  >;
  /** Whether the agent answers questions: off, a mention is no question. */
  readonly agentAnswers: boolean;
  /** The PR now, its author's login, and the reviews that stand on it. */
  readonly pull: (pr: PrNumber) => Effect.Effect<PrRead, unknown>;
  /**
   * When `review` came to wait on a human: the time its latest end was said on the PR (`endKey`
   * of its `ends`). None where it was said nothing.
   */
  readonly askedAt: (review: ReviewRecord) => Effect.Effect<Option.Option<number>, unknown>;
  readonly told: (pr: PrNumber, now: PullNow) => Effect.Effect<Told, unknown>;
  /** MergeLoop's threads on the PR, as GitHub has them now. */
  readonly threads: (pr: PrNumber) => Effect.Effect<ReadonlyArray<ReviewThread>, unknown>;
  readonly canWrite: (login: string) => Effect.Effect<boolean, unknown>;
  /** How the App is called into a thread: `@<slug>`. */
  readonly mention: Effect.Effect<string, unknown>;
  /** A comment on the PR, as the App's. */
  readonly comment: (pr: PrNumber, body: string) => Effect.Effect<void, unknown>;
}

/** A person's latest review of the PR that approves or asks for changes, as GitHub has it now. */
export interface Standing {
  readonly login: string;
  /** `APPROVED` or `CHANGES_REQUESTED`. */
  readonly state: string;
  readonly commit: Option.Option<string>;
}

/** The PR as the step reads it. */
export interface PrRead {
  readonly now: PullNow;
  readonly author: Option.Option<string>;
  /**
   * Each person's standing review, of the latest 20 writers' that GitHub lists
   * (`standingReviews`), a person's alone.
   */
  readonly standing: ReadonlyArray<Standing>;
}

/** What the step came to for one PR. */
export type ReplyOutcome =
  | { readonly kind: "answered"; readonly pr: PrNumber; readonly status: "approved" | "changes" }
  /** Taken, with nothing to answer: why. */
  | { readonly kind: "dropped"; readonly pr: PrNumber; readonly why: string }
  /** Taken: its threads read, an ask still unanswered. */
  | { readonly kind: "unanswered"; readonly pr: PrNumber }
  /** Taken: its threads read, `questions` put to the agent. */
  | { readonly kind: "asked"; readonly pr: PrNumber; readonly questions: number }
  /** Taken: the PR told, once for its review, how to answer it. */
  | { readonly kind: "nudged"; readonly pr: PrNumber }
  /** Kept: the step's share spent before it, read from `until`. */
  | { readonly kind: "spent"; readonly pr: PrNumber; readonly until: number }
  /** Kept: backing off, not read before `until`. */
  | { readonly kind: "held"; readonly pr: PrNumber; readonly until: number }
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
  for (let at = b.indexOf(m); at !== -1; at = b.indexOf(m, at + 1))
    if (!word(pointBefore(b, at)) && !word(pointAt(b, at + m.length))) return true;
  return false;
};

/** The code point of `s` that ends at `at`, a pair of surrogates read as one. */
const pointBefore = (s: string, at: number): string | undefined =>
  (s.codePointAt(at - 2) ?? 0) > 0xffff ? s.slice(at - 2, at) : s[at - 1];

/** The code point of `s` that begins at `at`, a pair of surrogates read as one. */
const pointAt = (s: string, at: number): string | undefined =>
  (s.codePointAt(at) ?? 0) > 0xffff ? s.slice(at, at + 2) : s[at];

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

/** How many questions a review takes: each a named number, to change in this one place. */
export const QUESTION_LIMITS: QuestionLimits = { perFinding: 3, perReview: 10, perDay: 50 };

/** A question put to the agent in a thread, and who put it. */
export interface ThreadQuestion {
  readonly finding: string;
  readonly text: string;
  readonly by: string;
}

/**
 * The questions the review's threads put to the agent, as GitHub has them now: each open thread's
 * last reply that mentions the App, on a finding the review takes a question about. Who asked,
 * and whether they may, is the caller's to check: a reply that is not a person's has no one's name,
 * MergeLoop's own or any App's, and no one of no name may.
 */
export const threadQuestions = (
  review: ReviewRecord,
  threads: ReadonlyArray<ReviewThread>,
  mention: string,
): Array<ThreadQuestion> =>
  review.findings
    .filter((f) => takesQuestion(review, f))
    .flatMap((f): Array<ThreadQuestion> => {
      const title = Review.threadTitle(f.finding.title);
      const t = threads.find((t) => Option.getOrUndefined(Review.findingTitle(t.body)) === title);
      if (t === undefined || t.resolved || Option.isNone(t.reply)) return [];
      const { login, body } = t.reply.value;
      if (!mentions(body, mention)) return [];
      return [{ finding: f.finding.id, text: Str.trim(body), by: login }];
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
  note = "",
): ReviewAnswers => {
  const changes = [...answers.values()].some((a) => a.call === "change");
  const owed = review.findings.some((f) => f.sent_back);
  return { answers, by, note, status: changes || owed ? "changes" : "approved" };
};

/** The note a request for changes carries when its body says none: the Rust's. */
export const NO_NOTE = "Asked for changes on GitHub.";

/**
 * A review of the PR at the head the agent reviewed, by someone who may write: an approval
 * answers each ask as fine, a request for changes each as the change it notes, and makes the
 * review `changes` whatever it asked, as one the agent could not make is sent back whole.
 */
export const reviewedAnswer = (
  review: ReviewRecord,
  reply: Extract<Replied, { kind: "approved" | "changes_requested" }>,
): ReviewAnswers => {
  const asks = review.findings.filter((f) => f.asked);
  if (reply.kind === "approved")
    return answered(review, new Map(asks.map((f) => [f.finding.id, { call: "fine" }])), reply.by);
  const note = Str.trim(plain(Str.trim(reply.note), ANSWER_NOTE_CHARS)) || NO_NOTE;
  const changes = new Map<string, Review.Answer>(
    asks.map((f) => [f.finding.id, { call: "change", note }]),
  );
  return { ...answered(review, changes, reply.by, note), status: "changes" };
};

/** Why a reply did not answer the review, as the PR is told. */
export type Missed =
  | { readonly kind: "said" }
  | { readonly kind: "other commit"; readonly commit: string }
  | { readonly kind: "no write" };

/** A commit's first 7, where it reads as one; untrusted text is never shown. */
const shortSha = (sha: string): string =>
  /^[0-9a-f]{7,64}$/i.test(sha) ? `\`${sha.slice(0, 7)}\`` : "another commit";

/**
 * What the PR is told, as the Rust's `nudge`: that its review still holds it, why `login`'s
 * reply did not clear it, and how to. `login` is one `isLogin` takes.
 */
export const nudgeText = (
  review: ReviewRecord,
  login: string,
  missed: Missed,
  mention: string,
): string => {
  const asks = review.findings.filter((f) => f.asked).length;
  const what =
    review.status === "failed"
      ? "the agent's review failed, so it waits for a human's review"
      : asks === 1
        ? "it asks a human about 1 thing"
        : `it asks a human about ${asks} things`;
  const answer =
    asks === 0
      ? "Approve the PR, or request changes"
      : `Answer each ask in its thread: resolve it if it's fine as it is, or reply with the change it needs.${askTheAgent(`Reply there with ${mention} to ask the agent about it first.`)} Approving the PR answers them all as fine, and requesting changes sends them all to the author`;
  const how =
    missed.kind === "said"
      ? `Comments here don't answer it. ${answer}.`
      : missed.kind === "other commit"
        ? `Your review is of ${shortSha(missed.commit)}, but the agent reviewed ${shortSha(review.headSha)}, so it doesn't answer it. ${answer}.`
        : "Your review doesn't answer it: only someone who can push to the repo may. Ask someone who can.";
  return `@${login}, MergeLoop's review still holds this PR: ${what}. ${how} The PR keeps its place in the queue meanwhile.`;
};

const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Whether `reply` is still its author's standing review of the PR: their latest that approves or
 * asks for changes, of the same commit, in the same state. One dismissed, or since followed by
 * another, does not stand. Where GitHub has more than the 20 read and theirs is not among them,
 * it is not known to stand: no answer, and the reply is dropped.
 */
export const stands = (
  read: Pick<PrRead, "standing">,
  reply: Extract<Replied, { kind: "approved" | "changes_requested" }>,
): boolean => {
  const mine = read.standing.find((s) => sameLogin(s.login, reply.by));
  if (mine === undefined) return false;
  const state = reply.kind === "approved" ? "APPROVED" : "CHANGES_REQUESTED";
  return mine.state === state && Option.contains(mine.commit, reply.commit);
};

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

  /** What a PR's replies come to; taken by the caller, whatever it is. */
  const decide = (pr: PrNumber, kept: ReadonlyArray<KeptReply>, now: number) =>
    Effect.gen(function* () {
      const dropped = (why: string): ReplyOutcome => ({ kind: "dropped", pr, why });
      const latest = yield* d.store.latestReview(pr);
      if (Option.isNone(latest)) return dropped("no review");
      const review = latest.value;
      // Only a review that waits on a human is answered or nudged; threads answer only asks. Where
      // the agent answers questions, a review that sent something back is asked about in them.
      const waits = review.status === "asks" || review.status === "failed";
      const asking =
        d.agentAnswers && review.status === "changes" && review.findings.some((f) => f.sent_back);
      if (!waits && !asking) return dropped("asks no one");
      // A reply heard before the review came to ask answers nothing of it: the person never saw it.
      const asked = yield* d.askedAt(review);
      const heard = kept.filter((k) => Option.exists(asked, (t) => k.heardAt >= t));
      if (heard.length === 0 && kept.length > 0) return dropped("heard before it asked");
      const ofPr = waits ? heard.filter((k) => k.fact.kind !== "thread") : [];
      const inThreads =
        review.status === "asks" || asking ? heard.filter((k) => k.fact.kind === "thread") : [];
      if (ofPr.length === 0 && inThreads.length === 0)
        return dropped(review.status === "asks" || asking ? "no thread replied in" : "asks no one");
      // Why nothing of the PR is answered now, once read: not told to merge, or merging into
      // another branch than the review was made for, which answers nothing of it there.
      let read: (PrRead & { readonly stop: string | undefined }) | undefined;
      const told = Effect.gen(function* () {
        if (read !== undefined) return read;
        const pull = yield* d.pull(pr);
        // The last of the standing reviews, as many as GitHub's read lists: each asks one check.
        const standing = pull.standing.slice(-STANDING_REVIEWS_READ);
        const stop = !ReviewStatus.answersFor(review, pull.now.trunk)
          ? "for another branch"
          : (yield* d.told(pr, pull.now)).requested
            ? undefined
            : "not told to merge";
        read = { ...pull, standing, stop };
        return read;
      });
      const settle = (answer: ReviewAnswers) =>
        Effect.gen(function* () {
          if (!(yield* d.store.answerReview(review.id, answer, now)))
            return dropped("answered already");
          yield* Effect.logInfo("the agent's review is answered on GitHub").pipe(
            Effect.annotateLogs({ pr, review: review.id, by: answer.by, status: answer.status }),
          );
          return { kind: "answered", pr, status: answer.status } as ReplyOutcome;
        });

      // A review of the PR, or something said on it, the earliest heard first. Whether the review
      // still stands is read before whether its reviewer may write: only one that stands answers.
      let missed: { readonly by: string; readonly missed: Missed } | undefined;
      let gone = false;
      let classified = false;
      for (const k of ofPr) {
        const f = k.fact;
        if (f.kind === "thread") continue;
        if (f.kind === "said") {
          missed ??= { by: f.by, missed: { kind: "said" } };
          continue;
        }
        if (f.commit !== review.headSha) {
          missed ??= { by: f.by, missed: { kind: "other commit", commit: f.commit } };
          continue;
        }
        const pulled = yield* told;
        if (pulled.stop !== undefined) return dropped(pulled.stop);
        // Still that person's review on GitHub, of that commit, in that state, and they may write.
        if (stands(pulled, f)) {
          if (yield* may(f.by)) return yield* settle(reviewedAnswer(review, f));
          missed ??= { by: f.by, missed: { kind: "no write" } };
          continue;
        }
        // One that no longer stands answers nothing. Only the first, and only while nothing else
        // missed, is asked whether its reviewer may write, to tell them why it did not count.
        if (missed === undefined && !classified) {
          classified = true;
          if (!(yield* may(f.by))) {
            missed = { by: f.by, missed: { kind: "no write" } };
            continue;
          }
        }
        gone = true;
      }

      // Its threads, read once however many replied in them.
      let threads: ReplyOutcome | undefined;
      if (inThreads.length > 0) {
        // A stranger's word costs its writer check alone.
        let writer = false;
        for (const k of inThreads) {
          writer = yield* may(k.fact.by);
          if (writer) break;
        }
        if (!writer) threads = dropped("by no one who may write");
        else {
          const { stop, author } = yield* told;
          if (stop !== undefined) return dropped(stop);
          const threadsNow = yield* d.threads(pr);
          const mention = yield* d.mention;
          const found = review.status === "asks" ? threadAnswers(review, threadsNow, mention) : [];
          const answers = new Map<string, Review.Answer>();
          let last = "";
          for (const a of found) {
            const own =
              a.answer.call === "change" && Option.exists(author, (l) => sameLogin(l, a.by));
            if (own || !(yield* may(a.by))) continue;
            answers.set(a.finding, a.answer);
            last = a.by;
          }
          // Settled by its threads: settled approved, it takes no question; still holding the PR, a
          // finding sent back does.
          const settled = everyAskAnswered(review, answers)
            ? yield* settle(answered(review, answers, last))
            : undefined;
          const questions = d.agentAnswers
            ? yield* ask(review, threadQuestions(review, threadsNow, mention), now)
            : 0;
          if (settled !== undefined) return settled;
          threads =
            questions > 0
              ? { kind: "asked", pr, questions }
              : review.status === "asks"
                ? { kind: "unanswered", pr }
                : dropped("no question for the agent");
        }
      }

      // Told how to answer, once for the review, where nothing answered it.
      if (missed === undefined || !isLogin(missed.by))
        return threads ?? dropped(gone ? "no longer stands" : "by no one named");
      if (!(yield* d.store.nudgeReview(review.id, now))) return threads ?? dropped("told already");
      const nudge = Effect.gen(function* () {
        const { stop } = yield* told;
        if (stop !== undefined) return dropped(stop);
        const body = nudgeText(review, missed.by, missed.missed, yield* d.mention);
        yield* d.comment(pr, body);
        return { kind: "nudged", pr } as ReplyOutcome;
      });
      // Not told after all: a later reply tries again.
      const out = yield* Effect.onExit(nudge, (exit) =>
        exit._tag === "Success" && exit.value.kind === "nudged"
          ? Effect.void
          : Effect.ignore(d.store.releaseNudge(review.id)),
      );
      return out;
    });

  /**
   * Each of `questions` put to the agent by someone who may write, kept unless a repeat, over a
   * limit, which is warned of and nothing more, or no longer taken by the review: how many were
   * kept.
   */
  const ask = (review: ReviewRecord, questions: ReadonlyArray<ThreadQuestion>, now: number) =>
    Effect.gen(function* () {
      let kept = 0;
      for (const q of questions) {
        if (!(yield* may(q.by))) continue;
        const asked = yield* d.store.askQuestion(
          review.id,
          q.finding,
          q.text,
          q.by,
          now,
          QUESTION_LIMITS,
        );
        if (asked.kind === "asked") kept++;
        else if (asked.kind === "over")
          yield* Effect.logWarning("a question for the agent is over its limit: not kept").pipe(
            Effect.annotateLogs({
              repo: d.repo,
              pr: review.number,
              review: review.id,
              finding: q.finding,
              limit: asked.limit,
            }),
          );
      }
      return kept;
    });

  const onePr = (pr: PrNumber, kept: ReadonlyArray<KeptReply>, now: number) =>
    Effect.tap(decide(pr, kept, now), () => d.clear(kept));

  /** Whether the step dropped the replies kept too long this wake. */
  let expired = false;

  /** Said once, as a hold begins: why, until when, and the PR where it is one's. */
  const holding = (why: string, until: number, pr?: PrNumber, more: object = {}) =>
    Effect.logWarning("people's replies to the agent's review are held").pipe(
      Effect.annotateLogs({
        repo: d.repo,
        why,
        until,
        ...(pr === undefined ? {} : { pr }),
        ...more,
      }),
    );

  /**
   * The pace a pass read and what it has come to: kept by the pass's end where it changed, or a
   * time read was taken as less; one that fails or is cut short keeps it too, as it can.
   */
  let passing: { readonly changed: () => boolean; readonly pace: () => RepliesPace } | undefined;
  const kept = Effect.suspend(() =>
    passing?.changed() === true ? d.setPace(passing.pace()) : Effect.void,
  );

  return (now: number): Effect.Effect<ReadonlyArray<ReplyOutcome>, unknown> =>
    Effect.gen(function* () {
      passing = undefined;
      let prs = yield* d.replied(REPLY_PRS_PER_PASS);
      // None kept: the pace neither read nor written.
      if (prs.length === 0) return [];
      const stored = yield* d.pace;
      const read = paceAt(stored, now);
      const capped = clamped(stored, now);
      let pace = read;
      passing = {
        changed: () => capped || JSON.stringify(pace) !== JSON.stringify(read),
        pace: () => pace,
      };
      // The replies kept too long dropped once a wake; a PR backing off with none left released.
      let dropped = 0;
      if (!expired) {
        expired = true;
        dropped = yield* d.expire(now);
        if (dropped > 0 && pace.backoff.length > 0) {
          const still = new Set(yield* d.stillReplied(pace.backoff.map((b) => b.pr)));
          pace = released(pace, (pr) => !still.has(pr));
        }
      }
      const out: Array<ReplyOutcome> = [];
      /** The window's share spent: the step, not held now, held to its end, said as it begins. */
      const cool = Effect.gen(function* () {
        pace = cooled(pace);
        yield* holding("this minute's share is spent", pace.hold);
        return pace.hold;
      });
      if (pace.hold > now) {
        out.push({ kind: "spent", pr: prs[0] as PrNumber, until: pace.hold });
        prs = [];
      } else if (dropped > 0 || pace.backoff.length > 0)
        prs = yield* d.replied(REPLY_PRS_PER_PASS, {
          held: heldPrs(pace, now),
          // Of those that ran out, the one whose back-off ended first.
          overran: [...pace.backoff].sort((a, b) => a.until - b.until).map((b) => b.pr),
        });
      const wake = yield* RequestCount;
      for (const [i, pr] of prs.entries()) {
        // Its share of the window's requests, never what the take keeps of the wake's.
        const left = REPLY_REQUESTS_PER_WAKE - pace.spent;
        const room = Math.min(
          left,
          wake.limit === undefined
            ? Number.POSITIVE_INFINITY
            : wake.limit - TAKE_RESERVE_REQUESTS - wake.count,
        );
        if (room <= 0) {
          // The window's share spent: held to its end. Only the wake's: the next wake's.
          out.push({ kind: "spent", pr, until: left <= 0 ? yield* cool : now });
          break;
        }
        // Its whole share to itself: nothing spent before it in this window. One that ran out
        // so before is read with nothing less: at the next window, or the next wake's.
        const whole = room === REPLY_REQUESTS_PER_WAKE;
        if (!whole && pace.backoff.some((b) => b.pr === pr)) {
          const until = left < REPLY_REQUESTS_PER_WAKE ? pace.start + REPLY_WINDOW_MS : now;
          out.push({ kind: "spent", pr, until });
          break;
        }
        const share: Counter = { count: wake.count, limit: wake.count + room };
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
        ).pipe(
          Effect.provideService(RequestCount, share),
          // Its requests floored: none sent while the installation's allowance is low.
          Effect.provideService(AllowanceFloor, true),
          // What it sent counted, however it ends: cut short or dying too.
          Effect.ensuring(
            Effect.sync(() => {
              pace = { ...pace, spent: pace.spent + share.count - wake.count };
              wake.count = share.count;
            }),
          ),
        );
        if (r._tag === "Success") {
          out.push(r.success);
          pace = released(pace, (p) => p === pr);
          continue;
        }
        // The installation's allowance low: its replies kept, the step held to the pool's reset (no
        // further than the most), said as the hold begins; no back-off, and the take goes on.
        if (isFloored(r.failure)) {
          pace = { ...pace, hold: Math.min(r.failure.reset, now + REPLIES_HOLD_MOST_MS) };
          yield* holding("the installation's allowance is low", pace.hold, pr, {
            pool: r.failure.pool,
            remaining: r.failure.remaining,
            limit: r.failure.limit,
          });
          out.push({ kind: "spent", pr, until: pace.hold });
          break;
        }
        // Its share run out mid-PR: kept, the step held to the window's end, which is whole
        // then. With the whole share to itself, more than one PR's bound: that PR backed off,
        // and those after it read at the window's end.
        if (isBudgetExceeded(r.failure)) {
          if (!whole) {
            out.push({ kind: "spent", pr, until: yield* cool });
            break;
          }
          // Past the threshold, a PR with no reply kept stops backing off before one is added,
          // and this one is added only if a reply of it is still kept.
          if (pace.backoff.length >= BACKOFF_PRUNE_AT && !pace.backoff.some((b) => b.pr === pr)) {
            const still = new Set(yield* d.stillReplied([...pace.backoff.map((b) => b.pr), pr]));
            pace = released(pace, (p) => !still.has(p));
            if (!still.has(pr)) {
              out.push({ kind: "spent", pr, until: yield* cool });
              break;
            }
          }
          const off = backedOff(pace, pr, now);
          pace = off.pace;
          yield* holding("a PR's replies cost more than one PR's bound", off.until, pr);
          out.push({ kind: "failed", pr, next: off.until });
          const next = prs[i + 1];
          if (next !== undefined) out.push({ kind: "spent", pr: next, until: pace.hold });
          break;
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
      // A PR backing off, not read: when it may be, where nothing said of it.
      const first = soonest(pace, now);
      const held = pace.backoff.find((b) => b.until === first);
      if (held !== undefined && !out.some((o) => o.pr === held.pr))
        out.push({ kind: "held", pr: held.pr, until: held.until });
      yield* kept;
      return out;
    }).pipe(Effect.onExit((exit) => (exit._tag === "Success" ? Effect.void : Effect.ignore(kept))));
};
