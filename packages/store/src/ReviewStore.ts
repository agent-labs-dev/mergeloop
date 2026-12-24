// The agent's reviews of the repo's queued PRs, one per PR head. Ported from `ReviewStore` in
// `crates/store/src/review.rs`, for the repo whose database this is.
//
// A review is claimed with a fence, `claim`, that every claim bumps: a worker's writes count only
// while it holds the latest. Postgres picked the next review with `FOR UPDATE SKIP LOCKED`; the
// repo's object is the only writer, so it picks the next eligible row, in the same order. A
// claim's write and its read of the whole review run in one transaction: what it returns is what
// it wrote, whatever else runs. A review's findings are rows of `review_findings`, their evidence
// capped by `Review.capEvidence` on every write.
import { type PrNumber, Review, ReviewStatus, Str } from "@mergeloop/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import { paceOf, REPLIES_PACE_KEY, REPLY_KINDS, repliesDueAt } from "./Heard.ts";
import {
  bit,
  capped as cappedText,
  clipUtf8,
  DAY_MS,
  decodeJson,
  encodeJson,
  integers,
  iso,
  naturals,
  nullable,
  option,
  rowFits,
  stringify,
} from "./internal.ts";
import { StoreError, wrap } from "./StoreError.ts";

/** How long a claimed run may go without finishing before another worker takes it again. */
export const STALE_MS = 45 * 60_000;

/** A review as stored. */
export interface ReviewRecord {
  readonly id: number;
  readonly number: PrNumber;
  readonly headSha: string;
  /**
   * A commit of `head` whose changes a review approved: the approved head, or one a rebase made
   * of it. Only the commits after it need reading. `None` reads the whole PR.
   */
  readonly sinceHead: Option.Option<string>;
  /** What the head changes since it left its base, from GitHub: `None` if it was not read. */
  readonly diffId: Option.Option<string>;
  /**
   * The branch it was made for, the one its PR merged into then: a review of another branch does
   * not answer for the PR. `None` for one made before it was kept, which answers for any.
   */
  readonly trunk: Option.Option<string>;
  readonly status: ReviewStatus.ReviewStatus;
  /** Which taking of it this is: a worker's writes count only while it is the latest. */
  readonly claim: number;
  /**
   * How many ends it has had: moved on by each end the agent's review writes (a conclusion's, or
   * its worker's failed end), and by nothing else. A post owed, and the activity line of an end,
   * name the end by it.
   */
  readonly ends: number;
  /** Why the agent could not review: a human reviews the whole PR. */
  readonly error: Option.Option<string>;
  /** The agent does not review this PR at all, so a retry gives the same answer. */
  readonly refused: boolean;
  /** The run reached its time or turns on this budget, which a retry reaches again. */
  readonly ranOut: Option.Option<Review.RanOut>;
  readonly attempts: number;
  readonly summary: string;
  readonly findings: ReadonlyArray<Review.Judged>;
  readonly asked: ReadonlyArray<string>;
  /** By finding id, in code point order as Rust's `BTreeMap`. */
  readonly answers: Review.Answers;
  readonly answeredBy: Option.Option<string>;
  readonly note: string;
  readonly questions: ReadonlyArray<Review.Question>;
  /** How long it waited on a human, from asking to their answer. `None` until they answer. */
  readonly waitedSecs: Option.Option<number>;
  /** RFC 3339. */
  readonly createdAt: string;
  readonly updatedAt: string;
  /**
   * How its last post owed ended where it did not go out: `dropped`, its PR no longer in the
   * queue, owed again once the PR is back on this head; `given_up`, never posted. Absent otherwise.
   */
  readonly postEnded?: PostEnded;
  /** How many times its post was owed again after a drop: absent where never. */
  readonly postRound?: number;
  /** Its post is owed: absent where none is. */
  readonly postDue?: true;
  /** A reply an answer to one of its questions owes is not yet settled: absent where none is. */
  readonly replyOwed?: true;
}

/**
 * What an author's retry of a review's given-up post came to: owed again, at its end and round;
 * refused at the author's retries' limit; or refused as the review is no longer one whose post
 * was given up (its post owed already, settled, or the review answered or moved on).
 */
export type PostRetried =
  | { readonly kind: "done"; readonly end: number; readonly round: number }
  | { readonly kind: "limit" }
  | { readonly kind: "changed" };

/** How a post owed ended where it did not go out. */
export type PostEnded = "dropped" | "given_up";

/** How many times a review's post may be owed again after a drop: the next drop gives it up. */
export const MAX_POST_ROUNDS = 5;

/** The findings the agent asks a human about. */
export const asks = (review: ReviewRecord): ReadonlyArray<Review.Judged> =>
  review.findings.filter((f) => f.asked);

/** What a finished run of the agent found. */
export interface ReviewDone {
  /** `asks`, `changes`, `approved` or `failed`. */
  readonly status: ReviewStatus.ReviewStatus;
  readonly error: Option.Option<string>;
  /** The agent does not review this PR at all: `error` says why. */
  readonly refused: boolean;
  /** The run reached its time or turns, and on which budget: `error` says how. */
  readonly ranOut: Option.Option<Review.RanOut>;
  readonly summary: string;
  readonly findings: ReadonlyArray<Review.Judged>;
  readonly asked: ReadonlyArray<string>;
}

/** A human's answers to a review's asks. */
export interface ReviewAnswers {
  readonly answers: Review.Answers;
  readonly by: string;
  readonly note: string;
  /** What the human's answer makes of the review. */
  readonly status: "approved" | "changes";
}

/** The agent's answer to a question, or why it has none: Rust's `Result<String, String>`. */
export type QuestionAnswer = { readonly answer: string } | { readonly error: string };

/**
 * A delivered answer to a question, as its delivery is taken: the agent's text and whether its
 * verdict withdraws the finding (read from the whole text, before the store keeps it bounded), or
 * why there is none.
 */
export type AnswerDelivered =
  | {
      readonly kind: "answered";
      readonly text: string;
      readonly withdraws: Option.Option<Review.Outcome>;
    }
  | { readonly kind: "failed"; readonly why: string };

/**
 * What the store made of a delivered answer: no such attempt awaited; that attempt concluded
 * already; its question no longer open; its answer kept, the review no longer the PR's latest or
 * no longer asking or sending back (nothing else done); answered, its reply owed; or answered,
 * the finding withdrawn, its reply owed.
 */
export type AnswerTaken =
  | { readonly kind: "not awaited" | "replayed" | "unchanged" | "superseded" | "answered" }
  /** The finding `finding` withdrawn on it. */
  | { readonly kind: "withdrew"; readonly finding: string };

/** How many questions a review takes, counted from what it keeps: its own rows, and the repo's. */
export interface QuestionLimits {
  /** Questions about one finding of one review. */
  readonly perFinding: number;
  /** Questions of one review. */
  readonly perReview: number;
  /**
   * Answer runs begun today, UTC, across the repo, and the questions that can still become one:
   * not answered, on a review its PR's latest that asks or asks for changes, with no run today.
   */
  readonly perDay: number;
}

/** What asking a question came to: kept, a repeat, over one of its limits, or taken by none. */
export type QuestionAsked =
  | { readonly kind: "asked"; readonly question: Review.Question }
  | { readonly kind: "repeat" }
  /** The review is no longer its PR's latest, or it or its finding takes no question now. */
  | { readonly kind: "closed" }
  | { readonly kind: "over"; readonly limit: "finding" | "review" | "day" };

/** A reply an answer owes in its finding's thread. */
export interface QuestionReplyDue {
  readonly review: number;
  readonly question: string;
  /** This question's answer withdrew the finding: the reply resolves its thread. */
  readonly withdrew: boolean;
  /** Since when it is owed: its answer's delivery. */
  readonly owedAt: number;
  /** When it was last tried and left owed; absent where it never was. */
  readonly triedAt?: number;
}

type Row = {
  id: number;
  number: number;
  head_sha: string;
  since_head: string | null;
  diff_id: string | null;
  trunk: string | null;
  status: string;
  claim: number;
  ends: number;
  error: string | null;
  refused: number;
  ran_out: string | null;
  attempts: number;
  summary: string;
  asked: string;
  answers: string;
  answered_by: string | null;
  note: string;
  created_at: number;
  updated_at: number;
  asked_at: number | null;
  answered_at: number | null;
  post_ended: string | null;
  post_round: number;
  post_due: number;
  /** A reply an answer to one of its questions owes is not yet settled. */
  reply_owed: number;
  /** The review's questions, as a JSON array of `QuestionRow`s. */
  questions: string;
  /** One finding of the review, on each row the join gives it; NULL for a review without. */
  finding_position: number | null;
  finding: string | null;
};

const QuestionRow = Schema.Struct({
  position: Schema.Number,
  id: Schema.String,
  finding: Schema.String,
  question: Schema.String,
  asked_by: Schema.String,
  answer: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
});
type QuestionRow = typeof QuestionRow.Type;

/**
 * A review's columns, with its questions. `select` joins its findings, a row each, in the same
 * statement: a read is never torn between a review, its findings and its questions. Findings are
 * not aggregated into one value as questions are: 25 of them can pass the 8 MB a value may hold.
 */
const COLUMNS = `id, number, head_sha, since_head, diff_id, trunk, status, claim, ends, error, refused, ran_out,
  attempts, summary, asked, answers, answered_by, note, created_at, updated_at,
  asked_at, answered_at, post_ended, post_round, post_due,
  EXISTS (SELECT 1 FROM review_questions q WHERE q.review = reviews.id AND q.reply_due = 1)
    AS reply_owed,
  (SELECT json_group_array(json_object('position', q.position, 'id', q.id,
      'finding', q.finding, 'question', q.question, 'asked_by', q.asked_by,
      'answer', q.answer, 'error', q.error))
    FROM review_questions q WHERE q.review = reviews.id) AS questions`;

/** The most findings a review keeps: Rust's `FINDINGS_MAX`, which the review job caps them to. */
export const FINDINGS_MAX = 25;

/**
 * The most questions a review keeps: four for each of its findings. Rust keeps no limit (a
 * question is each new comment a writer leaves on a finding's thread), but here a review's
 * questions are read back as one JSON value, which may not pass the 8 MiB a value holds.
 */
export const QUESTIONS_MAX = 4 * FINDINGS_MAX;

/**
 * Whether `review` takes a question about its finding `f`: it asks or asks for changes, and `f`
 * has its thread, is asked or sent back, and is neither withdrawn, settled, nor answered by a
 * person.
 */
export const takesQuestion = (review: ReviewRecord, f: Review.Judged): boolean =>
  (review.status === "asks" || review.status === "changes") &&
  f.threaded &&
  (f.asked || f.sent_back) &&
  !f.withdrawn &&
  Option.isNone(f.outcome) &&
  !review.answers.has(f.finding.id);

/**
 * The caps, in UTF-8 bytes, on a question's parts. `json_group_array` writes each byte of text as
 * at most 6 (a control character as `\u00XX`), and a question may hold both an answer and an
 * error, so `QUESTIONS_MAX` questions at every cap read back as at most
 * 100 × (6 × (100 + 4,000 + 100 + 8,000 + 1,000) + 200) = 7,940,000 bytes, under 8 MiB.
 */
export const QUESTION_CAPS = {
  finding: 100,
  question: 4_000,
  askedBy: 100,
  answer: 8_000,
  error: 1_000,
} as const;

const decodeFinding = decodeJson(Review.Judged, "finding");
const encodeFinding = encodeJson(Review.Judged, "finding");

/** The finding with its evidence within the store's limits, as every write stores it. */
const capped = (j: Review.Judged): Review.Judged =>
  Option.isNone(j.finding.evidence)
    ? j
    : {
        ...j,
        finding: { ...j.finding, evidence: Option.map(j.finding.evidence, Review.capEvidence) },
      };
const decodeRanOut = decodeJson(Review.RanOut, "ran out");
const encodeRanOut = encodeJson(Review.RanOut, "ran out");
const decodeAsked = decodeJson(Schema.Array(Schema.String), "asked");
const decodeAnswerMap = decodeJson(Schema.Record(Schema.String, Review.Answer), "answers");
const encodeAnswer = encodeJson(Review.Answer, "answer");
const decodeQuestions = decodeJson(Schema.Array(QuestionRow), "questions");

const byCodePoint = <A>(entries: Iterable<readonly [string, A]>): Array<readonly [string, A]> =>
  [...entries].sort(([a], [b]) => Str.compareCodePoints(a, b));

/** Answers as serde writes a `BTreeMap`: keys in code point order, which `JSON.stringify` of an object does not keep. */
const encodeAnswers = (answers: Review.Answers): Effect.Effect<string, StoreError> =>
  Effect.map(
    Effect.forEach(byCodePoint(answers), ([id, answer]) =>
      Effect.map(encodeAnswer(answer), (json) => `${JSON.stringify(id)}:${json}`),
    ),
    (fields) => `{${fields.join(",")}}`,
  );

const decodeAnswers = (text: string): Effect.Effect<Review.Answers, StoreError> =>
  Effect.map(decodeAnswerMap(text), (o) => new Map(byCodePoint(Object.entries(o))));

/** Postgres `EXTRACT(EPOCH FROM answered_at - asked_at)::INT`, which rounds half away from zero. */
const waited = (row: Row): Option.Option<number> => {
  if (row.answered_at === null || row.asked_at === null) return Option.none();
  const secs = (row.answered_at - row.asked_at) / 1000;
  return Option.some(Math.max(Math.sign(secs) * Math.round(Math.abs(secs)), 0));
};

const question = (q: QuestionRow): Review.Question => ({
  id: q.id,
  finding: q.finding,
  question: q.question,
  by: q.asked_by,
  answer: option(q.answer),
  error: option(q.error),
});

const parseStatus = (s: string): Effect.Effect<ReviewStatus.ReviewStatus, StoreError> =>
  Option.match(ReviewStatus.parse(s), {
    onNone: () => Effect.fail(new StoreError({ message: `bad status ${JSON.stringify(s)}` })),
    onSome: Effect.succeed,
  });

/** A review's rows, one per finding, as one record. */
const record = (rows: readonly [Row, ...Array<Row>]): Effect.Effect<ReviewRecord, StoreError> =>
  Effect.gen(function* () {
    const row = rows[0];
    const findings = yield* Effect.forEach(
      rows
        .filter((r): r is Row & { finding: string; finding_position: number } => r.finding !== null)
        .sort((a, b) => a.finding_position - b.finding_position),
      (r) => decodeFinding(r.finding),
    );
    const questions = [...(yield* decodeQuestions(row.questions))].sort(
      (a, b) => a.position - b.position,
    );
    return {
      id: row.id,
      number: row.number,
      headSha: row.head_sha,
      sinceHead: option(row.since_head),
      diffId: option(row.diff_id),
      trunk: option(row.trunk),
      status: yield* parseStatus(row.status),
      claim: row.claim,
      ends: row.ends,
      error: option(row.error),
      refused: row.refused === 1,
      ranOut: row.ran_out === null ? Option.none() : Option.some(yield* decodeRanOut(row.ran_out)),
      attempts: row.attempts,
      summary: row.summary,
      findings,
      asked: yield* decodeAsked(row.asked),
      answers: yield* decodeAnswers(row.answers),
      answeredBy: option(row.answered_by),
      note: row.note,
      questions: questions.map(question),
      waitedSecs: waited(row),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      ...(row.post_ended === "dropped" || row.post_ended === "given_up"
        ? { postEnded: row.post_ended }
        : {}),
      ...(row.post_round === 0 ? {} : { postRound: row.post_round }),
      ...(row.post_due === 1 ? { postDue: true as const } : {}),
      ...(row.reply_owed === 1 ? { replyOwed: true as const } : {}),
    };
  });

/** The joined rows as records, in the order the rows came, a review's rows together. */
const records = (rows: ReadonlyArray<Row>) => {
  const byReview = new Map<number, [Row, ...Array<Row>]>();
  for (const row of rows) {
    const seen = byReview.get(row.id);
    if (seen === undefined) byReview.set(row.id, [row]);
    else seen.push(row);
  }
  return Effect.forEach([...byReview.values()], record);
};

const first = (rows: ReadonlyArray<Row>) => Effect.map(records(rows), (rs) => option(rs[0]));

/**
 * A run a review's worker asked of the job runner: review `review`'s attempt `attempt`, or the
 * answer's to its question `question`.
 */
export type ReviewAttempt =
  | { readonly review: number; readonly kind: "review"; readonly attempt: number }
  | {
      readonly review: number;
      readonly kind: "answer";
      readonly question: string;
      readonly attempt: number;
    };

/** An attempt recorded as awaited, not concluded: which, and when. */
export interface AttemptRecord {
  readonly attempt: ReviewAttempt;
  readonly awaitedAt: number;
}

/**
 * What a delivered review attempt does to its review, where the review still waits on a run of
 * its own head: dropped for a newer head of its PR (`stale`); run again `after` milliseconds on
 * for an error outside the PR, an attempt spent, while its attempts then stay below `below`
 * (`retry`); else its end handed to the conclusion (`conclude`).
 */
export type DeliveryEnd =
  | { readonly kind: "stale" }
  | {
      readonly kind: "retry";
      readonly error: string;
      readonly after: number;
      readonly below: number;
    }
  | { readonly kind: "conclude" };

/**
 * What a delivery's take did: nothing, the attempt never recorded or forgotten (`not awaited`), or
 * concluded before (`replayed`); else it concluded the attempt and, with it, left the review as it
 * was (`unchanged`: it had ended, is of another head, or has an end due already), dropped it
 * (`stale`), put it back to run again (`retried`), or handed its end to the conclusion (`due`).
 */
export type DeliveryTaken = "not awaited" | "replayed" | "unchanged" | "stale" | "retried" | "due";

/**
 * Whose end the conclusion writes: the one a delivery of `attempt` handed it (`due`), taken only
 * while that attempt's end is the one due, whatever the review's claim; or the worker's own,
 * under its claim, which yields to an end due (`claim`).
 */
export type ConcludeBy =
  | { readonly kind: "due"; readonly attempt: number }
  | { readonly kind: "claim"; readonly claim: number };

/**
 * How a review is concluded: dropped, its PR pushed to or no longer told to merge (`stale`), or
 * ended with `done`, settling what earlier reviews of its PR held it for (`settles`: each earlier
 * review's findings and their outcomes), its post then owed.
 */
export type ConcludeEnd =
  | { readonly kind: "stale" }
  | {
      readonly kind: "done";
      readonly done: ReviewDone;
      readonly settles: ReadonlyArray<
        readonly [number, ReadonlyArray<readonly [string, Review.Outcome]>]
      >;
    };

/**
 * A post owed, as the post lists them: its review, and the end it is owed for (the review's
 * count of ends when that end was written), which `postDone` is fenced by.
 */
export interface PostDue {
  readonly review: number;
  readonly end: number;
  /** When it was last tried and left owed: absent where it never was. */
  readonly triedAt?: number;
  /** A try of it was begun (`postBegun`): absent where none ever was. */
  readonly begun?: true;
  /** How many times it was owed again after a drop: absent where never. */
  readonly round?: number;
  /** When it was last owed again: what its bound is reckoned from. Absent where never. */
  readonly owedAt?: number;
}

/** An end due, as the conclusion lists them: its review, its attempt, and what it brought. */
export interface EndDue extends DeliveryDue {
  readonly review: number;
  /** The wait after its last failed try: none where none has failed. */
  readonly wait: Option.Option<number>;
}

/** A review's end a delivery handed to the conclusion: its attempt, and what it brought. */
export interface DeliveryDue {
  readonly attempt: number;
  readonly delivery: string;
  readonly concludedAt: number;
}

export class ReviewStore extends Context.Service<
  ReviewStore,
  {
    readonly review: (id: number) => Effect.Effect<Option.Option<ReviewRecord>, StoreError>;
    /** The PR's newest review, of whatever head. */
    readonly latestReview: (pr: PrNumber) => Effect.Effect<Option.Option<ReviewRecord>, StoreError>;
    /** The newest review of this exact PR head, independent of reviews of intervening heads. */
    readonly reviewAtHead: (
      pr: PrNumber,
      head: string,
    ) => Effect.Effect<Option.Option<ReviewRecord>, StoreError>;
    /** The newest review of each of these PRs that has one, by PR. */
    readonly latestReviews: (
      prs: ReadonlyArray<PrNumber>,
    ) => Effect.Effect<ReadonlyArray<ReviewRecord>, StoreError>;
    /** The PR's reviews, newest first, up to `limit`. */
    readonly reviewsOf: (
      pr: PrNumber,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<ReviewRecord>, StoreError>;
    /**
     * The review of the PR at `head` for `trunk`: the one there is, or a new one, pending, of a
     * head that changes what `diffId` says, which reads only what came after `since` when it has
     * one. A stale one is pending again, for `trunk`, and keeps what it goes on from only when it
     * was for `trunk` or for any branch: else it goes on from `diffId` and `since`, no run spent.
     */
    readonly startReview: (
      pr: PrNumber,
      head: string,
      trunk: string,
      diffId: Option.Option<string>,
      since: Option.Option<string>,
      now: number,
    ) => Effect.Effect<ReviewRecord, StoreError>;
    /**
     * Review `id`'s post, given up, owed again as its author asked: only of `head`, only a review
     * for `trunk` or for any branch, concluded and answered by no one, while nothing is owed, and below `maxAttempts` of its
     * author's retries, which runs and posts share. Writes the post's columns and that count alone:
     * the review is as it concluded. Its round moves on, and its bound is reckoned from `now`.
     */
    readonly reowePostForAuthor: (
      id: number,
      head: string,
      trunk: string,
      maxAttempts: number,
      now: number,
    ) => Effect.Effect<PostRetried, StoreError>;
    /**
     * Re-queues a failed review when its author requests another bounded attempt, of a PR merging
     * into `trunk`: only a review for it, or for any branch.
     */
    readonly retryAuthorReview: (
      id: number,
      head: string,
      trunk: string,
      maxAttempts: number,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * The earliest time anything of the repo's reviews falls due, for the next pass to take it:
     * a pending review's retry time (none: now, 0), a running one's claim `stale` milliseconds on,
     * each only where `claimReview` would take it (no end due on its PR), and an end a delivery
     * handed to the conclusion when it is next tried (never tried: now, 0). None where nothing
     * will.
     */
    readonly dueAt: (stale: number) => Effect.Effect<Option.Option<number>, StoreError>;
    /**
     * The earliest time any of the repo's review work falls due: `dueAt`'s, each post owed when
     * it may next be tried, `postRetry` milliseconds after its last try at the soonest (never
     * tried: now, 0), and a person's reply kept and not yet taken (`Heard`): when the replies'
     * pace lets its PR be read, the step's hold and the PR's back-off, each no further than
     * `REPLIES_HOLD_MOST_MS` past `now` (none: 0). One read. None where nothing will.
     */
    readonly workDueAt: (
      stale: number,
      postRetry: number,
      now: number,
    ) => Effect.Effect<Option.Option<number>, StoreError>;
    /**
     * Takes the next review to run: a pending one due by `now`, or one a worker took `stale`
     * milliseconds ago or more, as a restart leaves it. It is running once taken, and is returned
     * as the claim wrote it.
     */
    readonly claimReview: (
      stale: number,
      now: number,
    ) => Effect.Effect<Option.Option<ReviewRecord>, StoreError>;
    /**
     * Ends a running review with what the agent found, its claim moved on as every end moves it.
     * False if it is no longer running, the worker no longer holds `claim`, or a delivery handed
     * its end to the conclusion.
     */
    readonly finishReview: (
      id: number,
      claim: number,
      done: ReviewDone,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * Puts a running review back to wait `after` milliseconds, once more, for an error outside the
     * PR, an attempt spent. False if it is no longer running, the worker no longer holds `claim`,
     * or a delivery handed its end to the conclusion.
     */
    readonly retryReview: (
      id: number,
      claim: number,
      error: string,
      after: number,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * Gives a running review's claim back to be taken again `after` milliseconds on, no attempt
     * spent and no error kept: it waits for what it needs. False as `retryReview`.
     */
    readonly waitReview: (
      id: number,
      claim: number,
      after: number,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * The PR moved on before the review finished: only a review its worker runs under `claim`.
     * False if the worker no longer holds `claim`, the review is not running, or a delivery
     * handed its end on.
     */
    readonly staleReview: (
      id: number,
      claim: number,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /** Lets go of every review and question a worker took, and ends those claims: how many. */
    readonly releaseReviews: (now: number) => Effect.Effect<number, StoreError>;
    /**
     * `after` changes what `before` did. An approval of `before` for `trunk`, or for any branch,
     * holds for `after` on `trunk`, which is not reviewed again. False if `before` has no such
     * approval, or `after` has a review already.
     */
    readonly carryReview: (
      pr: PrNumber,
      before: string,
      after: string,
      trunk: string,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * The queue's agent changed an approved PR from `before` to `after`, which waits, stale, for
     * a review of that change alone. A review not yet approved passes on the approval it goes from.
     */
    readonly reviewQueueChange: (
      pr: PrNumber,
      before: string,
      after: string,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /**
     * Records `at` as awaited before its run is sent: only while it holds (`attemptHolds`): its
     * review runs under that attempt as its claim; an answer's, while its review asks or sends
     * back, claimed under it, and the question is open. Whether it is recorded now: there, not
     * concluded, and still holding. A replay writes nothing new, and keeps its first time.
     */
    readonly attemptAwaited: (at: ReviewAttempt, now: number) => Effect.Effect<boolean, StoreError>;
    /**
     * Forgets `at`, not concluded: called only once its count was taken back, as a run the runner
     * never held, so that no later start takes it back again. Only while its review runs under
     * `claim` (an answer's, while its review is claimed under it and the question open). Whether
     * it was there.
     */
    readonly attemptForgotten: (
      at: ReviewAttempt,
      claim: number,
    ) => Effect.Effect<boolean, StoreError>;
    /** A delivery of `at` ended it: concluded once. Whether this concluded it. */
    readonly attemptConcluded: (
      at: ReviewAttempt,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * Whether `at` is still its review's (or its question's) current attempt: the review runs under
     * it as its claim (an answer's: the review asks or sends back, claimed under it, the question
     * open).
     */
    readonly attemptHolds: (at: ReviewAttempt) => Effect.Effect<boolean, StoreError>;
    /**
     * A delivery of review attempt `at`, of `head`, taken in one transaction: only where `at` is
     * awaited. It concludes `at`, keeping `delivery` (JSON) on its row, and, where the review
     * still waits on a run of `head` (pending or running) with no end due, does `end` to it. A
     * review with an end due is claimed by no worker, and no attempt of it holds, until the
     * conclusion takes it. Nothing is written for an attempt not awaited.
     */
    readonly attemptDelivered: (
      at: Extract<ReviewAttempt, { readonly kind: "review" }>,
      head: string,
      delivery: string,
      end: DeliveryEnd,
      now: number,
    ) => Effect.Effect<DeliveryTaken, StoreError>;
    /**
     * The reviews ended whose post to GitHub is still owed, by id, each with the end it is owed
     * for. A post owed is of one end, and only a review that ended owes one (SQLite keeps it): the
     * one door that takes a review out of its end, an author's retry, settles it in the same write.
     */
    readonly postsDue: Effect.Effect<ReadonlyArray<PostDue>, StoreError>;
    /**
     * The post owed for review `id`'s end `end` made, or given up for good: no longer owed. Only
     * for that end: a post owed for a later end of the review stays owed. A question claimed,
     * answered or released, which moves the review's claim, moves no end. Whether it was owed.
     */
    readonly postDone: (
      id: number,
      end: number,
      now: number,
      /** How it ended where it did not go out: kept for the gate to read. */
      ended?: PostEnded,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * Review `id`'s post, dropped as its PR left the queue, owed again: its PR is back on the head.
     * Only a concluded review's, only while nothing is owed, and only below `MAX_POST_ROUNDS`
     * rounds. Its bound is reckoned from `now`. Whether it was owed again.
     */
    readonly reowePost: (id: number, now: number) => Effect.Effect<boolean, StoreError>;
    /**
     * A try of the post owed for review `id`'s end `end` begun: marked before it sends anything.
     * Only for that end, while it is owed. Whether it was owed.
     */
    readonly postBegun: (id: number, end: number) => Effect.Effect<boolean, StoreError>;
    /**
     * The post owed for review `id`'s end `end` tried at `now` and left owed: the time its next
     * try is reckoned from. Only for that end, while it is owed. Whether it was owed.
     */
    readonly postTried: (
      id: number,
      end: number,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /** The ends a delivery handed to the conclusion, oldest first: what the conclusion drains. */
    readonly endsDue: (now: number) => Effect.Effect<ReadonlyArray<EndDue>, StoreError>;
    /**
     * A try of end due `attempt` of review `id` failed: it waits `wait`, next due `nextAt`. Only
     * while that end is still due, and its review open.
     */
    readonly endTried: (
      id: number,
      attempt: number,
      wait: number,
      nextAt: number,
    ) => Effect.Effect<boolean, StoreError>;
    /** When review `id` last began waiting to start: none for no such review. */
    readonly waitingSince: (id: number) => Effect.Effect<Option.Option<number>, StoreError>;
    /**
     * Concludes review `id` in one transaction: only while it is pending or running and holds for
     * `by` (the end due of that very attempt, the one the conclusion read; or the worker's claim,
     * no end due). Dropped (`stale`) or ended (`done`), that attempt's end due cleared and its
     * claim moved on with it, so no worker holding the claim it had writes past its end; ended,
     * the earlier reviews' findings it settles are settled and its post is owed (`post_due`).
     * Whether it concluded it: nothing is written where it did not.
     */
    readonly concludeReview: (
      id: number,
      by: ConcludeBy,
      end: ConcludeEnd,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /** The end of review `review` a delivery handed to the conclusion, if one is due. */
    readonly deliveryDue: (review: number) => Effect.Effect<Option.Option<DeliveryDue>, StoreError>;
    /** Whether `at` is awaited: recorded, and no delivery concluded it. */
    readonly isAttemptAwaited: (at: ReviewAttempt) => Effect.Effect<boolean, StoreError>;
    /** The attempts of review `review` awaited and not concluded, oldest first. */
    readonly attemptsAwaiting: (
      review: number,
    ) => Effect.Effect<ReadonlyArray<AttemptRecord>, StoreError>;
    /** A human answered the review's asks, or reviewed a PR whose review failed. False if it no longer waits on one. */
    readonly answerReview: (
      id: number,
      answers: ReviewAnswers,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /** Marks the review as having told the PR how to answer it. False if it told it already, or it no longer waits on a human. */
    readonly nudgeReview: (id: number, now: number) => Effect.Effect<boolean, StoreError>;
    /** Undoes `nudgeReview`, as when posting the note failed. */
    readonly releaseNudge: (id: number) => Effect.Effect<void, StoreError>;
    /**
     * A person's question for the agent about finding `finding` of review `id`, its text cut to
     * the question's cap on a whole code point: kept, unless the same question by the same person
     * is kept already, or a limit of `limits` is reached, counted from the stored rows, in one
     * transaction.
     */
    readonly askQuestion: (
      id: number,
      finding: string,
      question: string,
      by: string,
      now: number,
      limits: QuestionLimits,
    ) => Effect.Effect<QuestionAsked, StoreError>;
    /** A human's question for the agent. Returns it, with its id. */
    readonly addQuestion: (
      id: number,
      finding: string,
      question: string,
      by: string,
      now: number,
    ) => Effect.Effect<Review.Question, StoreError>;
    /**
     * Takes the review whose waiting question was asked first, as `claimReview` does, with the
     * first question it has waiting.
     */
    readonly claimQuestion: (
      stale: number,
      now: number,
    ) => Effect.Effect<Option.Option<readonly [ReviewRecord, Review.Question]>, StoreError>;
    /**
     * The agent's answer to a question, or why it has none, its reply owed where `owed`. False if
     * the worker no longer holds `claim`.
     */
    readonly answerQuestion: (
      id: number,
      claim: number,
      question: string,
      answer: QuestionAnswer,
      now: number,
      owed?: boolean,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * Gives back the claim on a review a question was taken under, to be taken again `after`
     * milliseconds on. False if the worker no longer holds `claim`.
     */
    readonly releaseQuestion: (
      id: number,
      claim: number,
      after: number,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * The day's count a question is held to at `now`, as asking one counts it (`QuestionLimits`),
     * but for question `question` of review `id` itself, which is about to become a run: neither
     * its pending entry nor its own runs not yet concluded.
     */
    /**
     * When question `question` of review `id` was asked: its review's own time where its row
     * keeps none.
     */
    readonly questionAskedAt: (id: number, question: string) => Effect.Effect<number, StoreError>;
    readonly questionsToday: (
      now: number,
      id: number,
      question: string,
    ) => Effect.Effect<number, StoreError>;
    /**
     * A delivery of answer attempt `at`, taken in one transaction, matched by its attempt's record
     * alone, never by the review's claim: only where `at` is awaited, which it concludes. Where its
     * question is still open, its answer or why it has
     * none is kept, bounded to the question's caps, and the review's claim given back. Only where
     * the review still asks or sends something back and is the PR's latest does the answer act:
     * its reply is owed, and, its finding sent back and its verdict withdrawing it, the finding is
     * withdrawn as `withdrawFinding` withdraws it.
     */
    readonly answerDelivered: (
      at: Extract<ReviewAttempt, { readonly kind: "answer" }>,
      ended: AnswerDelivered,
      now: number,
    ) => Effect.Effect<AnswerTaken, StoreError>;
    /**
     * In one read, what the posts step sends: the posts owed, as `postsDue` lists them, and the
     * replies answers owe, oldest first.
     */
    readonly owedDue: Effect.Effect<
      {
        readonly posts: ReadonlyArray<PostDue>;
        readonly replies: ReadonlyArray<QuestionReplyDue>;
        /** A question is open on a review that asks or asks for changes: one a take can claim. */
        readonly questionOpen: boolean;
      },
      StoreError
    >;
    /** Question `question`'s reply tried at `now` and left owed. Whether it was owed. */
    readonly questionReplyTried: (
      review: number,
      question: string,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;
    /** Question `question`'s reply sent, dropped or given up: no longer owed. Whether it was. */
    readonly questionReplyDone: (
      review: number,
      question: string,
    ) => Effect.Effect<boolean, StoreError>;
    /** How many answer runs the repo's questions began at `since` or later. */
    readonly questionRunsSince: (since: number) => Effect.Effect<number, StoreError>;
    /**
     * The agent withdrew a finding it sent back to the author. A review that held the PR for the
     * author alone, and now holds it for nothing, approves it. The status after, or `None` if the
     * finding was not sent back.
     */
    readonly withdrawFinding: (
      id: number,
      finding: string,
      outcome: Review.Outcome,
      now: number,
    ) => Effect.Effect<Option.Option<ReviewStatus.ReviewStatus>, StoreError>;
    /** What became of these findings, by id. A finding keeps the first outcome it was given. */
    readonly settleFindings: (
      id: number,
      outcomes: ReadonlyArray<readonly [string, Review.Outcome]>,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /** These findings of the review have a thread on the PR. */
    readonly markThreaded: (
      id: number,
      findings: ReadonlyArray<string>,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /**
     * The author resolved every thread of a review that held the PR for them alone: it approves.
     * False if it no longer holds for them alone.
     */
    readonly approveResolved: (id: number, now: number) => Effect.Effect<boolean, StoreError>;
    /** The reviews of the last `days`, newest first. */
    readonly reviewsSince: (
      days: number,
      now: number,
    ) => Effect.Effect<ReadonlyArray<ReviewRecord>, StoreError>;
    /** Every review of the PRs first reviewed in the last `days`, newest first. */
    readonly reviewsOfPrsSince: (
      days: number,
      now: number,
    ) => Effect.Effect<ReadonlyArray<ReviewRecord>, StoreError>;
  }
>()("@mergeloop/store/ReviewStore") {
  static readonly layer = Layer.effect(
    ReviewStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const columns = sql.literal(COLUMNS);

      /**
       * The reviews `where` picks, in `order`, up to `limit`, each with its findings: one
       * statement. The limit counts reviews, as the join comes after it.
       */
      const select = (where: Statement.Fragment, order: string, limit?: number) => {
        const by = sql.literal(order);
        const upTo = limit === undefined ? sql.literal("") : sql`LIMIT ${limit}`;
        return sql<Row>`SELECT ${columns}, f.position AS finding_position, f.finding AS finding
          FROM (SELECT * FROM reviews WHERE ${where} ORDER BY ${by} ${upTo}) reviews
          LEFT JOIN review_findings f ON f.review = reviews.id
          ORDER BY ${by}, f.position`;
      };

      const byId = (id: number) => Effect.flatMap(select(sql`id = ${id}`, "id"), first);

      const reviewsOf = (pr: PrNumber, limit: number) =>
        Effect.andThen(
          naturals({ limit }),
          Effect.flatMap(select(sql`number = ${pr}`, "id DESC", limit), records),
        );

      const findingsOf = (id: number) =>
        Effect.flatMap(
          sql<{ finding: string }>`SELECT finding FROM review_findings WHERE review = ${id}
            ORDER BY position`,
          (rows) => Effect.forEach(rows, (r) => decodeFinding(r.finding)),
        );

      /**
       * Replaces a review's findings, their evidence capped, a row each. Refuses more than
       * `FINDINGS_MAX`, or a finding past the size limit, before it writes.
       */
      const writeFindings = (id: number, findings: ReadonlyArray<Review.Judged>) =>
        Effect.gen(function* () {
          if (findings.length > FINDINGS_MAX) {
            return yield* new StoreError({
              message: `a review keeps at most ${FINDINGS_MAX} findings, not ${findings.length}`,
            });
          }
          const rows = yield* Effect.forEach(findings, (f) => encodeFinding(capped(f)));
          for (const [i, finding] of rows.entries()) {
            yield* fits("review_findings", { review: id, position: i + 1, finding });
          }
          yield* sql`DELETE FROM review_findings WHERE review = ${id}`;
          yield* Effect.forEach(
            rows,
            (finding, i) => sql`INSERT INTO review_findings (review, position, finding)
              VALUES (${id}, ${i + 1}, ${finding})`,
            { discard: true },
          );
        });

      const fits = rowFits(sql);
      const review = (id: number) => ({ where: sql`id = ${id}` });

      /**
       * What review `id` just settled, given to the same open findings of the PR's earlier
       * reviews for the same branch, or either for any: each time a finding was raised is settled
       * with it.
       */
      const carryBackOutcomes = (
        id: number,
        settled: ReadonlyArray<readonly [string, Review.Outcome]>,
        now: number,
      ) =>
        Effect.gen(function* () {
          if (settled.length === 0) return;
          const rows = yield* sql<{ id: number; answers: string }>`
            SELECT e.id, e.answers FROM reviews e, reviews r
            WHERE r.id = ${id} AND e.number = r.number AND e.id < r.id
              AND (e.trunk IS NULL OR r.trunk IS NULL OR e.trunk = r.trunk)
            ORDER BY e.id DESC`;
          for (const row of rows) {
            const findings = yield* findingsOf(row.id);
            const answers = yield* decodeAnswers(row.answers);
            const [carried, changed] = Review.carryBack(findings, answers, settled);
            if (changed) {
              yield* writeFindings(row.id, carried);
              yield* sql`UPDATE reviews SET updated_at = ${now} WHERE id = ${row.id}`;
            }
          }
        });

      /**
       * Changes a review's findings. `edit` gets them with the review's status and whether a
       * human answered it, and returns them with the status to save, or `None` to save nothing.
       */
      const editFindings = (
        id: number,
        now: number,
        edit: (
          findings: ReadonlyArray<Review.Judged>,
          status: ReviewStatus.ReviewStatus,
          answered: boolean,
        ) => Option.Option<readonly [ReadonlyArray<Review.Judged>, ReviewStatus.ReviewStatus]>,
        /**
         * What an edit that approves the review clears of how its post ended: both marks, where its
         * caller has seen nothing open on GitHub; a give-up alone; or nothing. An edit that leaves
         * the status as it was clears nothing.
         */
        approving: "both" | "given up" | "nothing" = "nothing",
      ) =>
        Effect.andThen(
          naturals({ id, now }),
          sql.withTransaction(
            Effect.gen(function* () {
              const [row] = yield* sql<{
                status: string;
                answered_by: string | null;
              }>`SELECT status, answered_by FROM reviews WHERE id = ${id}`;
              if (row === undefined) {
                return yield* new StoreError({ message: `no review ${id}` });
              }
              const before = yield* findingsOf(id);
              const edited = edit(before, yield* parseStatus(row.status), row.answered_by !== null);
              if (Option.isNone(edited)) return Option.none<ReviewStatus.ReviewStatus>();
              const [findings, status] = edited.value;
              yield* writeFindings(id, findings);
              const clears =
                status === "approved" && row.status !== "approved" ? approving : "nothing";
              yield* sql`UPDATE reviews SET status = ${status}, updated_at = ${now},
                  post_ended = CASE
                    WHEN ${clears} = 'both' THEN NULL
                    WHEN ${clears} = 'given up' AND post_ended = 'given_up' THEN NULL
                    ELSE post_ended END
                WHERE id = ${id}`;
              yield* carryBackOutcomes(id, Review.newlySettled(before, findings), now);
              return Option.some(status);
            }),
          ),
        );

      /** `UPDATE … RETURNING id` ran on one row. */
      const one = (rows: ReadonlyArray<unknown>) => rows.length === 1;

      /** Question `text` by `by` about `finding`, kept after the review's `n` others. */
      const insertQuestion = (
        id: number,
        finding: string,
        text: string,
        by: string,
        now: number,
        n: number,
      ) =>
        Effect.gen(function* () {
          if (n >= QUESTIONS_MAX) {
            return yield* new StoreError({
              message: `a review keeps at most ${QUESTIONS_MAX} questions`,
            });
          }
          const position = n + 1;
          const q: Review.Question = {
            id: `q${position}`,
            finding,
            question: text,
            by,
            answer: Option.none(),
            error: Option.none(),
          };
          yield* fits("review_questions", {
            review: id,
            position,
            id: q.id,
            finding,
            question: text,
            asked_by: by,
          });
          yield* sql`INSERT INTO review_questions
              (review, position, id, finding, question, asked_by, asked_at)
            VALUES (${id}, ${position}, ${q.id}, ${finding}, ${text}, ${by}, ${now})`;
          // A worker answering an earlier question keeps it: it takes this one once done.
          yield* sql`UPDATE reviews SET updated_at = ${now} WHERE id = ${id}`;
          return q;
        });

      /**
       * Review `id`'s finding `finding`, sent back, withdrawn as `outcome`: only the agent's own
       * hold lifts, a human's request for changes standing. The status after, or `None` where the
       * finding was not sent back.
       */
      const withdrawing = (id: number, finding: string, outcome: Review.Outcome, now: number) =>
        editFindings(
          id,
          now,
          (findings, status, answered) => {
            const i = findings.findIndex((f) => f.finding.id === finding && f.sent_back);
            const f = findings[i];
            if (f === undefined) return Option.none();
            const next = findings.map((g, j) =>
              j === i ? Review.settle({ ...f, sent_back: false, withdrawn: true }, outcome) : g,
            );
            const after =
              status === "changes" && !answered ? Review.reviewStatus(next, false) : status;
            return Option.some([next, after] as const);
          },
          // Approved with nothing seen of GitHub: a dropped post still goes out, to clear what the
          // PR shows; one given up no longer holds it.
          "given up",
        );

      /** The statuses a review ends in, the only ones that owe a post. */
      const ENDS: ReadonlyArray<ReviewStatus.ReviewStatus> = [
        "approved",
        "changes",
        "asks",
        "failed",
      ];

      /** These earlier findings of review `id` settled, each keeping the first outcome it had. */
      const settle = (
        id: number,
        outcomes: ReadonlyArray<readonly [string, Review.Outcome]>,
        now: number,
      ) =>
        editFindings(id, now, (findings, status) => {
          const next = [...findings];
          for (const [finding, outcome] of outcomes) {
            const i = next.findIndex((f) => f.finding.id === finding);
            const f = next[i];
            if (f !== undefined) next[i] = Review.settle(f, outcome);
          }
          return Option.some([next, status] as const);
        }).pipe(Effect.asVoid);

      /**
       * Review `id` ended with `done`, where `holds` (of `reviews`): its row and its findings, and
       * its post owed where `owed`: a post owed is of one end. Whether it ended it. Run inside the
       * caller's transaction.
       */
      const endRow = (
        id: number,
        holds: Statement.Fragment,
        done: ReviewDone,
        now: number,
        owed: boolean,
      ) =>
        Effect.gen(function* () {
          if (!ENDS.includes(done.status))
            return yield* new StoreError({ message: `a review does not end ${done.status}` });
          // A review the door does not take is not measured: it answers that it wrote nothing.
          const [held] = yield* sql<{
            id: number;
          }>`SELECT id FROM reviews WHERE id = ${id} AND ${holds}`;
          if (held === undefined) return false;
          const asked = yield* stringify(done.asked, "asked");
          const ranOut = Option.isSome(done.ranOut) ? yield* encodeRanOut(done.ranOut.value) : null;
          const error = nullable(done.error);
          yield* fits(
            "reviews",
            { error, summary: done.summary, asked, ran_out: ranOut },
            review(id),
          );
          const ended = one(
            yield* sql`UPDATE reviews SET status = ${done.status}, error = ${error},
                summary = ${done.summary}, asked = ${asked},
                refused = ${bit(done.refused)}, ran_out = ${ranOut},
                claimed_at = NULL, retry_at = NULL, updated_at = ${now},
                asked_at = CASE WHEN ${done.status} IN ('asks', 'failed') THEN ${now} END,
                post_due = ${bit(owed)}, ends = ends + 1,
                post_ended = NULL, post_owed_at = NULL, post_round = 0
              WHERE id = ${id} AND ${holds}
              RETURNING id`,
          );
          if (ended) yield* writeFindings(id, done.findings);
          return ended;
        });

      /**
       * A claim's `UPDATE … RETURNING id` and the read of what it wrote, in one transaction: both
       * drivers hold their one connection for a transaction, so no other statement runs between.
       */
      const claimed = (claim: Effect.Effect<ReadonlyArray<{ id: number }>, SqlError>) =>
        sql.withTransaction(
          Effect.flatMap(claim, (rows) =>
            rows[0] === undefined ? Effect.succeed(Option.none()) : byId(rows[0].id),
          ),
        );

      /** An attempt's key as its row holds it: no question for a review's own. */
      const keyOf = (at: ReviewAttempt) => ({ question: at.kind === "answer" ? at.question : "" });
      /**
       * No review of the PR of a review (as `reviews`) has an end due: the conclusion drains a PR's
       * ends before a later review of it runs, so that one reads what they came to.
       */
      const noEndDueOnItsPr = sql`NOT EXISTS (SELECT 1 FROM reviews o
        JOIN review_attempts d ON d.review = o.id
        WHERE o.number = reviews.number AND o.status IN ('pending', 'running')
          AND d.conclusion_due = 1)`;
      /**
       * The day's count of questions at `now`, UTC: the answer runs begun today, and the questions
       * that can still become one (not answered, on a review its PR's latest that asks or asks for
       * changes, with no run today). Where a take names question `taking` of review `of`, neither
       * its pending entry nor its own runs not yet concluded count: a run of it concluded does.
       */
      const dayCount = (now: number, of = 0, taking = "") => {
        const day = Math.floor(now / DAY_MS) * DAY_MS;
        return sql`((SELECT count(*) FROM review_attempts a
              WHERE a.kind = 'answer' AND a.awaited_at >= ${day}
                AND NOT (a.review = ${of} AND a.question = ${taking} AND a.concluded_at IS NULL))
            + (SELECT count(*) FROM review_questions q JOIN reviews r ON r.id = q.review
              WHERE q.answer IS NULL AND q.error IS NULL
                AND r.status IN ('asks', 'changes')
                AND r.id = (SELECT max(id) FROM reviews WHERE number = r.number)
                AND NOT EXISTS (SELECT 1 FROM review_attempts a
                  WHERE a.review = q.review AND a.kind = 'answer' AND a.question = q.id
                    AND a.awaited_at >= ${day})
                AND NOT (q.review = ${of} AND q.id = ${taking})))`;
      };
      /** A review (as `r`) that asks or asks for changes has a question open. */
      const questionOpen = sql`r.status IN ('asks', 'changes') AND EXISTS (SELECT 1
        FROM review_questions q WHERE q.review = r.id AND q.answer IS NULL AND q.error IS NULL)`;
      /** When each review and each end due falls due, as rows of `at`: `dueAt`'s. */
      const reviewsDue = (
        stale: number,
      ) => sql`SELECT CASE status WHEN 'pending' THEN coalesce(retry_at, 0)
          ELSE claimed_at + ${stale} END AS at
        FROM reviews
        WHERE status IN ('pending', 'running') AND ${noEndDueOnItsPr}
        UNION ALL
        SELECT coalesce(d.conclusion_next_at, 0)
          FROM review_attempts d JOIN reviews r ON r.id = d.review
          WHERE d.conclusion_due = 1 AND r.status IN ('pending', 'running')
        UNION ALL
        SELECT CASE WHEN r.claimed_at IS NULL THEN coalesce(r.retry_at, 0)
            ELSE r.claimed_at + ${stale} END
          FROM reviews r WHERE ${questionOpen}`;
      /** A review (as `reviews`) has no end a delivery handed to the conclusion still due. */
      const noEndDue = sql`NOT EXISTS (SELECT 1 FROM review_attempts d
        WHERE d.review = reviews.id AND d.conclusion_due = 1)`;
      const attemptArgs = (at: ReviewAttempt, more: Readonly<Record<string, number>>) =>
        Effect.andThen(
          Effect.andThen(
            naturals({ review: at.review, ...more }),
            integers({ attempt: at.attempt }, 1),
          ),
          at.kind === "answer" && at.question === ""
            ? Effect.fail(new StoreError({ message: "an answer's attempt names its question" }))
            : Effect.void,
        );
      /**
       * Whom an attempt's write is for: a review's, while it runs under `claim` with no end due;
       * an answer's, while its question is open.
       */
      const fence = (at: ReviewAttempt, claim: number) =>
        at.kind === "review"
          ? sql`EXISTS (SELECT 1 FROM reviews
              WHERE id = ${at.review} AND status = 'running' AND claim = ${claim}
                AND ${noEndDue})`
          : sql`EXISTS (SELECT 1 FROM reviews r JOIN review_questions q ON q.review = r.id
              WHERE r.id = ${at.review} AND r.status IN ('asks', 'changes')
                AND r.claimed_at IS NOT NULL AND r.claim = ${claim}
                AND q.id = ${at.question} AND q.answer IS NULL AND q.error IS NULL)`;
      /** The row of `at`. */
      const attemptWhere = (at: ReviewAttempt) =>
        sql`review = ${at.review} AND kind = ${at.kind} AND question = ${keyOf(at).question}
          AND attempt = ${at.attempt}`;
      /** Whether `at` has a row that holds `also`. */
      const recorded = (at: ReviewAttempt, also: Statement.Fragment) =>
        Effect.map(
          sql<{ n: number }>`SELECT count(*) AS n FROM review_attempts
            WHERE review = ${at.review} AND kind = ${at.kind} AND question = ${keyOf(at).question}
              AND attempt = ${at.attempt} AND ${also}`,
          (rows) => (rows[0]?.n ?? 0) > 0,
        );

      return ReviewStore.of({
        review: (id) => byId(id).pipe(wrap("read a review")),

        latestReview: (pr) =>
          reviewsOf(pr, 1).pipe(
            Effect.map((rs) => option(rs[0])),
            wrap("read the latest review"),
          ),

        reviewAtHead: (pr, head) =>
          select(sql`number = ${pr} AND head_sha = ${head}`, "created_at DESC, id DESC", 1).pipe(
            Effect.flatMap(first),
            wrap("read a review at a head"),
          ),

        latestReviews: (prs) =>
          select(
            sql`id IN (SELECT max(id) FROM reviews
              WHERE number IN (SELECT value FROM json_each(${JSON.stringify(prs)}))
              GROUP BY number)`,
            "number",
          ).pipe(Effect.flatMap(records), wrap("read the latest reviews")),

        reviewsOf: (pr, limit) => reviewsOf(pr, limit).pipe(wrap("read a PR's reviews")),

        startReview: (pr, head, trunk, diffId, since, now) =>
          Effect.gen(function* () {
            yield* naturals({ pr, now });
            return yield* sql.withTransaction(
              Effect.gen(function* () {
                yield* fits(
                  "reviews",
                  {
                    number: pr,
                    head_sha: head,
                    trunk,
                    since_head: nullable(since),
                    status: "pending",
                    // An absent id keeps the row's own, which then counts as kept.
                    ...(Option.isSome(diffId) ? { diff_id: diffId.value } : {}),
                  },
                  { where: sql`number = ${pr} AND head_sha = ${head}` },
                );
                // A stale review of the head waits for the agent again, for `trunk`. Made for
                // another branch, nothing of it goes on.
                const same = sql`(reviews.trunk IS NULL OR reviews.trunk = excluded.trunk)`;
                yield* sql`INSERT INTO reviews
                    (number, head_sha, trunk, diff_id, since_head, created_at, updated_at)
                  VALUES (${pr}, ${head}, ${trunk}, ${nullable(diffId)}, ${nullable(since)},
                    ${now}, ${now})
                  ON CONFLICT (number, head_sha) DO UPDATE
                  SET status = 'pending', claimed_at = NULL, updated_at = ${now},
                    waiting_since = ${now}, trunk = excluded.trunk,
                    diff_id = CASE WHEN ${same} THEN COALESCE(excluded.diff_id, reviews.diff_id)
                      ELSE excluded.diff_id END,
                    since_head = CASE WHEN ${same} THEN reviews.since_head
                      ELSE excluded.since_head END,
                    attempts = CASE WHEN ${same} THEN reviews.attempts ELSE 0 END
                  WHERE reviews.status = 'stale'`;
                const found = yield* select(sql`number = ${pr} AND head_sha = ${head}`, "id").pipe(
                  Effect.flatMap(first),
                );
                return yield* Option.match(found, {
                  onNone: () => Effect.fail(new StoreError({ message: "the review is gone" })),
                  onSome: Effect.succeed,
                });
              }),
            );
          }).pipe(wrap("start a review")),

        reowePostForAuthor: (id, head, trunk, maxAttempts, now) =>
          Effect.gen(function* () {
            yield* naturals({ id, maxAttempts, now });
            // A post given up is neither owed nor tried: `postDone` ends both.
            const given = sql`id = ${id} AND head_sha = ${head}
              AND (trunk IS NULL OR trunk = ${trunk}) AND post_ended = 'given_up' AND answered_by IS NULL
              AND status IN ('approved', 'changes', 'asks', 'failed')`;
            const [owed] = yield* sql<{ ends: number; post_round: number }>`UPDATE reviews
              SET post_due = 1, post_ended = NULL, post_begun = NULL,
                post_owed_at = ${now}, post_round = post_round + 1,
                author_attempts = author_attempts + 1, updated_at = ${now}
              WHERE ${given} AND author_attempts < ${maxAttempts}
              RETURNING ends, post_round`;
            if (owed !== undefined)
              return { kind: "done", end: owed.ends, round: owed.post_round } as const;
            // Not owed again: read why, to answer the author.
            const [still] = yield* sql`SELECT 1 AS given FROM reviews WHERE ${given}`;
            return still === undefined
              ? ({ kind: "changed" } as const)
              : ({ kind: "limit" } as const);
          }).pipe(wrap("owe a given-up post again")),

        retryAuthorReview: (id, head, trunk, maxAttempts, now) =>
          Effect.gen(function* () {
            yield* naturals({ id, maxAttempts, now });
            return one(
              yield* sql`UPDATE reviews
                SET status = 'pending', error = NULL, author_attempts = author_attempts + 1,
                    claimed_at = NULL, retry_at = NULL, updated_at = ${now}, post_due = 0,
                    waiting_since = ${now},
                    post_tried_at = NULL, post_ended = NULL, post_owed_at = NULL, post_round = 0
                WHERE id = ${id} AND head_sha = ${head} AND (trunk IS NULL OR trunk = ${trunk})
                  AND status = 'failed' AND refused = 0
                  AND ran_out IS NULL AND author_attempts < ${maxAttempts}
                RETURNING id`,
            );
          }).pipe(wrap("retry an author's review")),

        // The open reviews in one branch over `status IN (...)`, so it reads `reviews_todo`; a
        // running one with no claim's time is null, which `min` skips. A review on a PR with an
        // end due is not one the claim takes (the same fragment): the end's own time stands.
        dueAt: (stale) =>
          Effect.gen(function* () {
            yield* naturals({ stale });
            const [row] = yield* sql<{ at: number | null }>`SELECT min(at) AS at FROM (
                ${reviewsDue(stale)}
              )`;
            return Option.fromNullishOr(row?.at);
          }).pipe(wrap("read when the reviews fall due")),

        workDueAt: (stale, postRetry, now) =>
          Effect.gen(function* () {
            yield* naturals({ stale, postRetry, now });
            // One read: the reviews' and the posts' soonest, the PRs replied on, and the pace,
            // whose meaning `paceOf` alone decides.
            const [row] = yield* sql<{ at: number | null; prs: string; pace: string | null }>`
              SELECT (SELECT min(at) FROM (
                  ${reviewsDue(stale)}
                  UNION ALL
                  SELECT coalesce(post_tried_at + ${postRetry}, 0) FROM reviews WHERE post_due = 1
                  UNION ALL
                  SELECT coalesce(reply_tried_at + ${postRetry}, 0) FROM review_questions
                    WHERE reply_due = 1
                )) AS at,
                (SELECT json_group_array(DISTINCT pr) FROM heard_facts
                  WHERE kind IN ${sql.in(REPLY_KINDS)}) AS prs,
                (SELECT value FROM meta WHERE key = ${REPLIES_PACE_KEY}) AS pace`;
            const prs = JSON.parse(row?.prs ?? "[]") as Array<PrNumber>;
            const replies = repliesDueAt(
              row?.pace == null ? undefined : paceOf(row.pace),
              prs,
              now,
            );
            const times = [row?.at, replies].filter((t): t is number => t != null);
            return times.length === 0 ? Option.none() : Option.some(Math.min(...times));
          }).pipe(wrap("read when the review work falls due")),

        // One transaction: the claim returns the very row it wrote. A run claimed `stale` ms ago
        // or more is taken again, so 0 takes every one, even at the same instant.
        claimReview: (stale, now) =>
          Effect.gen(function* () {
            yield* naturals({ stale, now });
            return yield* claimed(
              sql<{ id: number }>`UPDATE reviews SET status = 'running', claim = claim + 1,
                  attempts = attempts + CASE WHEN status = 'running' THEN 1 ELSE 0 END,
                  claimed_at = ${now}, updated_at = ${now}
                WHERE id = (
                  SELECT id FROM reviews
                  WHERE ((status = 'pending' AND (retry_at IS NULL OR retry_at <= ${now}))
                     OR (status = 'running' AND claimed_at <= ${now - stale}))
                    AND ${noEndDueOnItsPr}
                  ORDER BY id LIMIT 1
                )
                RETURNING id`,
            );
          }).pipe(wrap("claim a review")),

        finishReview: (id, claim, done, now) =>
          Effect.gen(function* () {
            yield* naturals({ id, now });
            yield* integers({ claim });
            return yield* sql.withTransaction(
              Effect.gen(function* () {
                const ended = yield* endRow(
                  id,
                  sql`status = 'running' AND claim = ${claim} AND ${noEndDue}`,
                  done,
                  now,
                  false,
                );
                // Every end moves the claim on: no worker holding the one it had writes past it.
                if (ended) yield* sql`UPDATE reviews SET claim = claim + 1 WHERE id = ${id}`;
                return ended;
              }),
            );
          }).pipe(wrap("finish a review")),

        postsDue: sql<{
          id: number;
          ends: number;
          post_tried_at: number | null;
          post_begun: number | null;
          post_round: number;
          post_owed_at: number | null;
        }>`
          SELECT id, ends, post_tried_at, post_begun, post_round, post_owed_at FROM reviews
            WHERE post_due = 1 ORDER BY id`.pipe(
          Effect.map((rows) =>
            rows.map(
              (row): PostDue => ({
                review: row.id,
                end: row.ends,
                ...(row.post_tried_at === null ? {} : { triedAt: row.post_tried_at }),
                ...(row.post_begun === row.ends ? { begun: true as const } : {}),
                ...(row.post_round === 0 ? {} : { round: row.post_round }),
                ...(row.post_owed_at === null ? {} : { owedAt: row.post_owed_at }),
              }),
            ),
          ),
          wrap("list the posts owed"),
        ),

        postDone: (id, end, now, ended) =>
          Effect.gen(function* () {
            yield* naturals({ id, now });
            yield* integers({ end }, 1);
            return one(
              yield* sql`UPDATE reviews SET post_due = 0, post_tried_at = NULL, updated_at = ${now},
                  post_ended = ${ended ?? null}
                WHERE id = ${id} AND ends = ${end} AND post_due = 1
                RETURNING id`,
            );
          }).pipe(wrap("settle a post owed")),

        reowePost: (id, now) =>
          Effect.gen(function* () {
            yield* naturals({ id, now });
            return one(
              yield* sql`UPDATE reviews SET post_due = 1, post_ended = NULL, post_begun = NULL,
                  post_tried_at = NULL, post_owed_at = ${now}, post_round = post_round + 1,
                  updated_at = ${now}
                WHERE id = ${id} AND post_due = 0 AND post_ended = 'dropped'
                  AND status IN ('approved', 'changes', 'asks', 'failed')
                  AND post_round < ${MAX_POST_ROUNDS}
                RETURNING id`,
            );
          }).pipe(wrap("owe a dropped post again")),

        postBegun: (id, end) =>
          Effect.gen(function* () {
            yield* naturals({ id });
            yield* integers({ end }, 1);
            return one(
              yield* sql`UPDATE reviews SET post_begun = ${end}
                WHERE id = ${id} AND ends = ${end} AND post_due = 1
                RETURNING id`,
            );
          }).pipe(wrap("mark a post's try begun")),

        postTried: (id, end, now) =>
          Effect.gen(function* () {
            yield* naturals({ id, now });
            yield* integers({ end }, 1);
            return one(
              yield* sql`UPDATE reviews SET post_tried_at = ${now}
                WHERE id = ${id} AND ends = ${end} AND post_due = 1
                RETURNING id`,
            );
          }).pipe(wrap("record a post's try")),

        endsDue: (now) =>
          Effect.andThen(
            naturals({ now }),
            sql<{
              review: number;
              attempt: number;
              delivery: string;
              concluded_at: number;
              conclusion_wait: number | null;
            }>`
              SELECT d.review, d.attempt, d.delivery, d.concluded_at, d.conclusion_wait
              FROM review_attempts d JOIN reviews r ON r.id = d.review
              WHERE d.conclusion_due = 1 AND r.status IN ('pending', 'running')
                AND (d.conclusion_next_at IS NULL OR d.conclusion_next_at <= ${now})
              ORDER BY d.concluded_at, d.review`,
          ).pipe(
            Effect.map((rows) =>
              rows.map(
                (row): EndDue => ({
                  review: row.review,
                  attempt: row.attempt,
                  delivery: row.delivery,
                  concludedAt: row.concluded_at,
                  wait: Option.fromNullishOr(row.conclusion_wait),
                }),
              ),
            ),
            wrap("list the ends due"),
          ),

        endTried: (id, attempt, wait, nextAt) =>
          Effect.gen(function* () {
            yield* naturals({ id, nextAt });
            yield* integers({ attempt, wait }, 1);
            return one(
              yield* sql`UPDATE review_attempts
                SET conclusion_wait = ${wait}, conclusion_next_at = ${nextAt}
                WHERE review = ${id} AND kind = 'review' AND question = ''
                  AND attempt = ${attempt} AND conclusion_due = 1
                  AND EXISTS (SELECT 1 FROM reviews r
                    WHERE r.id = ${id} AND r.status IN ('pending', 'running'))
                RETURNING review`,
            );
          }).pipe(wrap("keep an end due's try")),

        waitingSince: (id) =>
          Effect.andThen(
            naturals({ id }),
            sql<{ at: number }>`SELECT coalesce(waiting_since, created_at) AS at
              FROM reviews WHERE id = ${id}`,
          ).pipe(
            Effect.map(([row]) => Option.fromNullishOr(row?.at)),
            wrap("read when a review began waiting"),
          ),

        concludeReview: (id, by, end, now) =>
          Effect.gen(function* () {
            yield* naturals({ id, now });
            if (by.kind === "claim") yield* integers({ claim: by.claim });
            else yield* integers({ attempt: by.attempt }, 1);
            // Whose end it is: that attempt's end due, whatever the claim; or the claim's, no end due.
            const dueOf = (attempt: number) => sql`review = ${id} AND kind = 'review'
              AND question = '' AND attempt = ${attempt} AND conclusion_due = 1`;
            const holds =
              by.kind === "due"
                ? sql`status IN ('pending', 'running')
                    AND EXISTS (SELECT 1 FROM review_attempts WHERE ${dueOf(by.attempt)})`
                : sql`status = 'running' AND claim = ${by.claim} AND ${noEndDue}`;
            return yield* sql.withTransaction(
              Effect.gen(function* () {
                const took =
                  end.kind === "stale"
                    ? one(
                        yield* sql`UPDATE reviews
                          SET status = 'stale', claimed_at = NULL, updated_at = ${now}
                          WHERE id = ${id} AND ${holds} RETURNING id`,
                      )
                    : yield* endRow(id, holds, end.done, now, true);
                if (!took) return false;
                // Its claim moves on: no worker holding the one it had writes past its end.
                yield* sql`UPDATE reviews SET claim = claim + 1 WHERE id = ${id}`;
                if (by.kind === "due")
                  yield* sql`UPDATE review_attempts
                    SET conclusion_due = 0, conclusion_wait = NULL, conclusion_next_at = NULL
                    WHERE ${dueOf(by.attempt)}`;
                if (end.kind === "done")
                  for (const [earlier, outcomes] of end.settles)
                    yield* settle(earlier, outcomes, now);
                return true;
              }),
            );
          }).pipe(wrap("conclude a review")),

        retryReview: (id, claim, error, after, now) =>
          Effect.gen(function* () {
            yield* naturals({ id, after, now });
            yield* integers({ claim });
            return yield* sql.withTransaction(
              Effect.andThen(
                fits("reviews", { error }, review(id)),
                Effect.map(
                  sql<{ id: number }>`UPDATE reviews SET status = 'pending', error = ${error},
                      attempts = attempts + 1, claimed_at = NULL, retry_at = ${now + after},
                      updated_at = ${now}
                    WHERE id = ${id} AND status = 'running' AND claim = ${claim} AND ${noEndDue}
                    RETURNING id`,
                  one,
                ),
              ),
            );
          }).pipe(wrap("retry a review")),
        waitReview: (id, claim, after, now) =>
          Effect.gen(function* () {
            yield* naturals({ id, after, now });
            yield* integers({ claim });
            const rows = yield* sql<{ id: number }>`UPDATE reviews
              SET status = 'pending', claimed_at = NULL, retry_at = ${now + after},
                  updated_at = ${now}
              WHERE id = ${id} AND status = 'running' AND claim = ${claim} AND ${noEndDue}
              RETURNING id`;
            return one(rows);
          }).pipe(wrap("let a review wait")),

        staleReview: (id, claim, now) =>
          Effect.gen(function* () {
            yield* naturals({ id, now });
            yield* integers({ claim });
            const rows = yield* sql`UPDATE reviews
              SET status = 'stale', claimed_at = NULL, updated_at = ${now}
              WHERE id = ${id} AND claim = ${claim} AND status = 'running'
                AND ${noEndDue}
              RETURNING id`;
            return one(rows);
          }).pipe(wrap("stale a review")),

        releaseReviews: (now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            const rows = yield* sql`UPDATE reviews
              SET status = CASE status WHEN 'running' THEN 'pending' ELSE status END,
                  claim = claim + 1, claimed_at = NULL, updated_at = ${now}
              WHERE claimed_at IS NOT NULL
              RETURNING id`;
            return rows.length;
          }).pipe(wrap("release reviews")),

        carryReview: (pr, before, after, trunk, now) =>
          Effect.gen(function* () {
            yield* naturals({ pr, now });
            return yield* sql.withTransaction(
              Effect.gen(function* () {
                // A copy of the approved review at another head, for `trunk`; its findings and
                // questions are copies of rows that fit, at the same size.
                const approved = sql`number = ${pr} AND head_sha = ${before} AND status = 'approved'
                  AND (trunk IS NULL OR trunk = ${trunk})`;
                yield* fits("reviews", { head_sha: after, trunk }, { where: approved });
                const [carried] = yield* sql<{ id: number }>`INSERT INTO reviews
                    (number, head_sha, trunk, diff_id, status, summary, asked, answers,
                     answered_by, note, created_at, updated_at)
                  SELECT number, ${after}, ${trunk}, diff_id, status, summary, asked, answers,
                    answered_by, note, ${now}, ${now}
                  FROM reviews
                  WHERE ${approved}
                  ON CONFLICT DO NOTHING
                  RETURNING id`;
                if (carried === undefined) return false;
                yield* sql`INSERT INTO review_findings (review, position, finding)
                  SELECT ${carried.id}, f.position, f.finding
                  FROM review_findings f JOIN reviews r ON r.id = f.review
                  WHERE r.number = ${pr} AND r.head_sha = ${before}
                  ORDER BY f.position`;
                yield* sql`INSERT INTO review_questions
                    (review, position, id, finding, question, asked_by, answer, error)
                  SELECT ${carried.id}, q.position, q.id, q.finding, q.question, q.asked_by,
                    q.answer, q.error
                  FROM review_questions q JOIN reviews r ON r.id = q.review
                  WHERE r.number = ${pr} AND r.head_sha = ${before}
                  ORDER BY q.position`;
                return true;
              }),
            );
          }).pipe(wrap("carry a review")),

        reviewQueueChange: (pr, before, after, now) =>
          Effect.gen(function* () {
            yield* naturals({ pr, now });
            yield* sql.withTransaction(
              Effect.andThen(
                // `since_head` is the earlier head or the one it read on from; its branch, the
                // earlier review's.
                fits(
                  "reviews",
                  { head_sha: after, since_head: before, status: "stale" },
                  {
                    where: sql`number = ${pr} AND head_sha = ${before}`,
                    columns: ["since_head", "trunk"],
                  },
                ),
                sql`INSERT INTO reviews (number, head_sha, trunk, status, since_head, created_at,
                updated_at)
              SELECT number, ${after}, trunk, 'stale',
                CASE status WHEN 'approved' THEN head_sha ELSE since_head END, ${now}, ${now}
              FROM reviews
              WHERE number = ${pr} AND head_sha = ${before}
                AND (status = 'approved' OR since_head IS NOT NULL)
              ON CONFLICT DO NOTHING`,
              ),
            );
          }).pipe(wrap("review a queue change")),

        attemptAwaited: (at, now) =>
          Effect.gen(function* () {
            yield* attemptArgs(at, { now });
            const { question } = keyOf(at);
            yield* fits("review_attempts", { kind: at.kind, question });
            // Written, and read back, in one transaction: recorded only where its fence holds now
            // and no delivery concluded it, a replay past either recording nothing.
            return yield* sql.withTransaction(
              Effect.andThen(
                sql`INSERT INTO review_attempts (review, kind, question, attempt, awaited_at)
                  SELECT ${at.review}, ${at.kind}, ${question}, ${at.attempt}, ${now}
                  WHERE ${fence(at, at.attempt)}
                  ON CONFLICT (review, kind, question, attempt) DO NOTHING`,
                recorded(at, sql`concluded_at IS NULL AND ${fence(at, at.attempt)}`),
              ),
            );
          }).pipe(wrap("record an attempt awaited")),
        attemptForgotten: (at, claim) =>
          Effect.gen(function* () {
            yield* attemptArgs(at, {});
            yield* integers({ claim }, 1);
            const { question } = keyOf(at);
            const rows = yield* sql<{ review: number }>`DELETE FROM review_attempts
              WHERE review = ${at.review} AND kind = ${at.kind} AND question = ${question}
                AND attempt = ${at.attempt} AND concluded_at IS NULL AND ${fence(at, claim)}
              RETURNING review`;
            return rows.length === 1;
          }).pipe(wrap("forget an attempt")),
        attemptConcluded: (at, now) =>
          Effect.gen(function* () {
            yield* attemptArgs(at, { now });
            const { question } = keyOf(at);
            const rows = yield* sql<{ review: number }>`UPDATE review_attempts
              SET concluded_at = max(${now}, awaited_at)
              WHERE review = ${at.review} AND kind = ${at.kind} AND question = ${question}
                AND attempt = ${at.attempt} AND concluded_at IS NULL
              RETURNING review`;
            return rows.length === 1;
          }).pipe(wrap("conclude an attempt")),
        attemptDelivered: (at, head, delivery, end, now) =>
          Effect.gen(function* () {
            yield* attemptArgs(at, { now, ...(end.kind === "retry" ? { after: end.after } : {}) });
            if (end.kind === "retry") yield* integers({ below: end.below }, 1);
            return yield* sql.withTransaction(
              Effect.gen(function* () {
                const [row] = yield* sql<{ concluded_at: number | null }>`SELECT concluded_at
                  FROM review_attempts WHERE ${attemptWhere(at)}`;
                if (row === undefined) return "not awaited" as const;
                if (row.concluded_at !== null) return "replayed" as const;
                // Bounded only where it is written: an answer that writes nothing is never refused.
                yield* fits("review_attempts", { delivery }, { where: attemptWhere(at) });
                // Its review still waits on a run of this head, no other delivery's end due.
                const [open] = yield* sql<{ attempts: number }>`SELECT attempts FROM reviews
                  WHERE id = ${at.review} AND status IN ('pending', 'running')
                    AND head_sha = ${head} AND ${noEndDue}`;
                const taken: DeliveryTaken =
                  open === undefined
                    ? "unchanged"
                    : end.kind === "stale"
                      ? "stale"
                      : end.kind === "retry" && open.attempts + 1 < end.below
                        ? "retried"
                        : "due";
                if (taken === "stale")
                  yield* sql`UPDATE reviews SET status = 'stale', claimed_at = NULL,
                    updated_at = ${now} WHERE id = ${at.review}`;
                if (taken === "retried" && end.kind === "retry") {
                  yield* fits("reviews", { error: end.error }, review(at.review));
                  yield* sql`UPDATE reviews SET status = 'pending', error = ${end.error},
                      attempts = attempts + 1, claimed_at = NULL,
                      retry_at = ${now + end.after}, updated_at = ${now}, waiting_since = ${now}
                    WHERE id = ${at.review}`;
                }
                yield* sql`UPDATE review_attempts
                  SET concluded_at = max(${now}, awaited_at), delivery = ${delivery},
                      conclusion_due = ${bit(taken === "due")}
                  WHERE ${attemptWhere(at)}`;
                return taken;
              }),
            );
          }).pipe(wrap("take a review attempt's delivery")),
        deliveryDue: (id) =>
          Effect.andThen(
            naturals({ id }),
            sql<{ attempt: number; delivery: string; concluded_at: number }>`
              SELECT d.attempt, d.delivery, d.concluded_at
              FROM review_attempts d JOIN reviews r ON r.id = d.review
              WHERE d.review = ${id} AND d.conclusion_due = 1
                AND r.status IN ('pending', 'running')`,
          ).pipe(
            Effect.map((rows) =>
              option(
                rows[0] === undefined
                  ? undefined
                  : {
                      attempt: rows[0].attempt,
                      delivery: rows[0].delivery,
                      concludedAt: rows[0].concluded_at,
                    },
              ),
            ),
            wrap("read a review's end due"),
          ),
        attemptHolds: (at) =>
          Effect.andThen(
            attemptArgs(at, {}),
            Effect.map(sql<{ n: number }>`SELECT ${fence(at, at.attempt)} AS n`, (rows) =>
              Boolean(rows[0]?.n),
            ),
          ).pipe(wrap("read an attempt's claim")),
        isAttemptAwaited: (at) =>
          Effect.andThen(attemptArgs(at, {}), recorded(at, sql`concluded_at IS NULL`)).pipe(
            wrap("read an attempt"),
          ),
        attemptsAwaiting: (review) =>
          Effect.andThen(
            naturals({ review }),
            sql<{
              kind: "review" | "answer";
              question: string;
              attempt: number;
              awaited_at: number;
            }>`
              SELECT kind, question, attempt, awaited_at FROM review_attempts
              WHERE review = ${review} AND concluded_at IS NULL
              ORDER BY awaited_at, attempt, kind, question`,
          ).pipe(
            Effect.map((rows) =>
              rows.map(
                (row): AttemptRecord => ({
                  attempt:
                    row.kind === "review"
                      ? { review, kind: "review", attempt: row.attempt }
                      : { review, kind: "answer", question: row.question, attempt: row.attempt },
                  awaitedAt: row.awaited_at,
                }),
              ),
            ),
            wrap("read the attempts awaited"),
          ),

        answerReview: (id, a, now) =>
          Effect.gen(function* () {
            yield* naturals({ id, now });
            // A status that is no answer is refused before the review is looked at, whatever it is.
            if (a.status !== "approved" && a.status !== "changes")
              return yield* new StoreError({
                message: `a human's answer does not make ${a.status}`,
              });
            const answers = yield* encodeAnswers(a.answers);
            return yield* sql.withTransaction(
              Effect.gen(function* () {
                const [row] = yield* sql`SELECT 1 FROM reviews
                  WHERE id = ${id} AND status IN ('asks', 'failed')`;
                if (row === undefined) return false;
                const before = yield* findingsOf(id);
                const findings = Review.settleAnswers(before, a.answers);
                yield* fits(
                  "reviews",
                  { status: a.status, answers, answered_by: a.by, note: a.note },
                  review(id),
                );
                yield* sql`UPDATE reviews SET status = ${a.status}, answers = ${answers},
                    answered_by = ${a.by}, note = ${a.note}, answered_at = ${now},
                    updated_at = ${now},
                    post_ended = CASE WHEN ${a.status} = 'approved' AND post_ended = 'given_up'
                      THEN NULL ELSE post_ended END
                  WHERE id = ${id}`;
                yield* writeFindings(id, findings);
                yield* carryBackOutcomes(id, Review.newlySettled(before, findings), now);
                return true;
              }),
            );
          }).pipe(wrap("answer a review")),

        nudgeReview: (id, now) =>
          Effect.gen(function* () {
            yield* naturals({ id, now });
            return one(
              yield* sql`UPDATE reviews SET nudged_at = ${now}
                WHERE id = ${id} AND status IN ('asks', 'failed') AND nudged_at IS NULL
                RETURNING id`,
            );
          }).pipe(wrap("nudge a review")),

        releaseNudge: (id) =>
          sql`UPDATE reviews SET nudged_at = NULL WHERE id = ${id}`.pipe(
            Effect.asVoid,
            wrap("release a nudge"),
          ),

        addQuestion: (id, finding, text, by, now) =>
          Effect.gen(function* () {
            yield* naturals({ id, now });
            yield* cappedText("finding id", finding, QUESTION_CAPS.finding);
            yield* cappedText("question", text, QUESTION_CAPS.question);
            yield* cappedText("login", by, QUESTION_CAPS.askedBy);
            return yield* sql.withTransaction(
              Effect.gen(function* () {
                const [found] = yield* sql<{ n: number }>`SELECT
                    (SELECT count(*) FROM review_questions WHERE review = ${id}) AS n
                  FROM reviews WHERE id = ${id}`;
                if (found === undefined) {
                  return yield* new StoreError({ message: `no review ${id}` });
                }
                return yield* insertQuestion(id, finding, text, by, now, found.n);
              }),
            );
          }).pipe(wrap("add a question")),

        askQuestion: (id, finding, question, by, now, limits) =>
          Effect.gen(function* () {
            yield* naturals({ id, now, ...limits });
            yield* cappedText("finding id", finding, QUESTION_CAPS.finding);
            yield* cappedText("login", by, QUESTION_CAPS.askedBy);
            const text = clipUtf8(question, QUESTION_CAPS.question);
            return yield* sql.withTransaction(
              Effect.gen(function* () {
                const [found] = yield* sql<{
                  latest: number;
                  n: number;
                  of_finding: number;
                  repeat: number;
                  today: number;
                }>`SELECT
                    id = (SELECT max(id) FROM reviews r WHERE r.number = reviews.number) AS latest,
                    (SELECT count(*) FROM review_questions WHERE review = ${id}) AS n,
                    (SELECT count(*) FROM review_questions
                      WHERE review = ${id} AND finding = ${finding}) AS of_finding,
                    EXISTS (SELECT 1 FROM review_questions WHERE review = ${id}
                      AND finding = ${finding} AND question = ${text} AND asked_by = ${by}) AS repeat,
                    ${dayCount(now)} AS today
                  FROM reviews WHERE id = ${id}`;
                if (found === undefined) {
                  return yield* new StoreError({ message: `no review ${id}` });
                }
                // As the review is now, not as its caller read it before GitHub's reads.
                const review = Option.getOrThrow(yield* byId(id));
                const f = review.findings.find((f) => f.finding.id === finding);
                if (found.latest !== 1 || f === undefined || !takesQuestion(review, f))
                  return { kind: "closed" } as const;
                if (found.repeat === 1) return { kind: "repeat" } as const;
                const over =
                  found.of_finding >= limits.perFinding
                    ? ("finding" as const)
                    : found.n >= limits.perReview
                      ? ("review" as const)
                      : found.today >= limits.perDay
                        ? ("day" as const)
                        : undefined;
                if (over !== undefined) return { kind: "over", limit: over } as const;
                const asked = yield* insertQuestion(id, finding, text, by, now, found.n);
                return { kind: "asked", question: asked } as const;
              }),
            );
          }).pipe(wrap("ask a question")),

        // One transaction, as `claimReview`. The review whose open question was asked first goes
        // first, by the questions' own order: Rust's `updated_at` ties within a millisecond.
        claimQuestion: (stale, now) =>
          Effect.gen(function* () {
            yield* naturals({ stale, now });
            const taken = yield* claimed(
              sql<{ id: number }>`UPDATE reviews SET claim = claim + 1, claimed_at = ${now}
                WHERE id = (
                  SELECT q.review FROM review_questions q JOIN reviews r ON r.id = q.review
                  WHERE q.answer IS NULL AND q.error IS NULL
                    AND r.status IN ('asks', 'changes')
                    AND ((r.claimed_at IS NULL AND (r.retry_at IS NULL OR r.retry_at <= ${now}))
                      OR r.claimed_at <= ${now - stale})
                  ORDER BY q.seq LIMIT 1
                )
                RETURNING id`,
            );
            return Option.flatMap(taken, (review) =>
              Option.map(
                Option.fromNullishOr(review.questions.find(Review.pending)),
                (q) => [review, q] as const,
              ),
            );
          }).pipe(wrap("claim a question")),

        answerQuestion: (id, claim, questionId, answer, now, owed = false) =>
          Effect.gen(function* () {
            yield* naturals({ id, now });
            yield* integers({ claim });
            const answered = "answer" in answer ? answer.answer : null;
            const failed = "error" in answer ? answer.error : null;
            if (answered !== null) yield* cappedText("answer", answered, QUESTION_CAPS.answer);
            if (failed !== null) yield* cappedText("question's error", failed, QUESTION_CAPS.error);
            return yield* sql.withTransaction(
              Effect.gen(function* () {
                // The first question by that id, as Rust's `find`.
                const question = sql`review = ${id} AND position = (SELECT min(position)
                  FROM review_questions WHERE review = ${id} AND id = ${questionId})`;
                // Only under the claim the take holds, on a review that takes questions, and on a
                // question still open: a delivery may have answered it meanwhile.
                const [held] = yield* sql`SELECT 1 FROM reviews r JOIN review_questions q
                    ON q.review = r.id AND ${question}
                  WHERE r.id = ${id} AND r.claim = ${claim} AND r.status IN ('asks', 'changes')
                    AND r.claimed_at IS NOT NULL
                    AND q.answer IS NULL AND q.error IS NULL`;
                if (held === undefined) return false;
                yield* fits(
                  "review_questions",
                  answered !== null ? { answer: answered } : { error: failed },
                  { where: question },
                );
                yield* sql`UPDATE review_questions SET answer = ${answered}, error = ${failed}
                  WHERE ${question}`;
                if (owed)
                  yield* sql`UPDATE review_questions SET reply_due = 1, reply_owed_at = ${now},
                      reply_tried_at = NULL, reply_withdrew = 0
                    WHERE ${question}`;
                yield* sql`UPDATE reviews SET claimed_at = NULL, updated_at = ${now}
                  WHERE id = ${id}`;
                return true;
              }),
            );
          }).pipe(wrap("answer a question")),

        releaseQuestion: (id, claim, after, now) =>
          Effect.andThen(
            Effect.andThen(naturals({ id, after, now }), integers({ claim })),
            sql`UPDATE reviews SET claimed_at = NULL, retry_at = ${now + after}, updated_at = ${now}
              WHERE id = ${id} AND claim = ${claim} AND status IN ('asks', 'changes')
                AND claimed_at IS NOT NULL
              RETURNING id`,
          ).pipe(Effect.map(one), wrap("give a question's claim back")),

        questionAskedAt: (id, question) =>
          Effect.andThen(
            naturals({ id }),
            sql<{ at: number }>`SELECT coalesce(q.asked_at, r.created_at) AS at
              FROM review_questions q JOIN reviews r ON r.id = q.review
              WHERE q.review = ${id} AND q.id = ${question}
              ORDER BY q.position LIMIT 1`,
          ).pipe(
            Effect.flatMap(([row]) =>
              row === undefined
                ? Effect.fail(
                    new StoreError({ message: `no question ${question} of review ${id}` }),
                  )
                : Effect.succeed(row.at),
            ),
            wrap("read when a question was asked"),
          ),

        questionsToday: (now, id, question) =>
          Effect.andThen(
            naturals({ now, id }),
            sql<{ n: number }>`SELECT ${dayCount(now, id, question)} AS n`,
          ).pipe(
            Effect.map(([row]) => row?.n ?? 0),
            wrap("count the day's questions"),
          ),

        withdrawFinding: (id, finding, outcome, now) =>
          withdrawing(id, finding, outcome, now).pipe(wrap("withdraw a finding")),

        answerDelivered: (at, ended, now) =>
          Effect.gen(function* () {
            yield* attemptArgs(at, { now });
            return yield* sql.withTransaction(
              Effect.gen(function* () {
                const [row] = yield* sql<{ concluded_at: number | null }>`SELECT concluded_at
                  FROM review_attempts WHERE ${attemptWhere(at)}`;
                if (row === undefined) return { kind: "not awaited" } as const;
                if (row.concluded_at !== null) return { kind: "replayed" } as const;
                yield* sql`UPDATE review_attempts SET concluded_at = max(${now}, awaited_at)
                  WHERE ${attemptWhere(at)}`;
                // The first question by that id, as `answerQuestion` reads it, while it is open.
                const question = sql`review = ${at.review} AND position = (SELECT min(position)
                  FROM review_questions WHERE review = ${at.review} AND id = ${at.question})`;
                const [open] = yield* sql<{ finding: string; acts: number }>`SELECT q.finding,
                    (r.status IN ('asks', 'changes')
                      AND r.id = (SELECT max(id) FROM reviews WHERE number = r.number)) AS acts
                  FROM review_questions q JOIN reviews r ON r.id = q.review
                  WHERE ${question} AND q.answer IS NULL AND q.error IS NULL`;
                if (open === undefined) return { kind: "unchanged" } as const;
                // Bounded to its caps: a text from outside is kept, never refused.
                const answer =
                  ended.kind === "answered" ? clipUtf8(ended.text, QUESTION_CAPS.answer) : null;
                const error =
                  ended.kind === "failed" ? clipUtf8(ended.why, QUESTION_CAPS.error) : null;
                yield* sql`UPDATE review_questions SET answer = ${answer}, error = ${error}
                  WHERE ${question}`;
                yield* sql`UPDATE reviews SET claimed_at = NULL, updated_at = ${now}
                  WHERE id = ${at.review}`;
                if (open.acts !== 1) return { kind: "superseded" } as const;
                const withdrew =
                  ended.kind === "answered" && Option.isSome(ended.withdraws)
                    ? Option.isSome(
                        yield* withdrawing(at.review, open.finding, ended.withdraws.value, now),
                      )
                    : false;
                yield* sql`UPDATE review_questions SET reply_due = 1, reply_owed_at = ${now},
                    reply_tried_at = NULL, reply_withdrew = ${bit(withdrew)}
                  WHERE ${question}`;
                return withdrew
                  ? ({ kind: "withdrew", finding: open.finding } as const)
                  : ({ kind: "answered" } as const);
              }),
            );
          }).pipe(wrap("take an answer's delivery")),

        owedDue: sql<{
          what: "post" | "reply" | "question";
          review: number;
          ends: number;
          tried_at: number | null;
          post_begun: number | null;
          post_round: number;
          owed_at: number | null;
          question: string | null;
          withdrew: number;
        }>`SELECT what, review, ends, tried_at, post_begun, post_round, owed_at, question, withdrew
          FROM (
            SELECT 'post' AS what, id AS review, ends, post_tried_at AS tried_at, post_begun,
                post_round, post_owed_at AS owed_at, NULL AS question, 0 AS withdrew, id AS ord
              FROM reviews WHERE post_due = 1
            UNION ALL
            SELECT 'reply', review, 0, reply_tried_at, NULL, 0, reply_owed_at, id, reply_withdrew,
                seq
              FROM review_questions WHERE reply_due = 1
            UNION ALL
            SELECT 'question', 0, 0, NULL, NULL, 0, NULL, NULL, 0, 0
              WHERE EXISTS (SELECT 1 FROM reviews r WHERE ${questionOpen})
          ) ORDER BY what, ord`.pipe(
          Effect.map((rows) => ({
            questionOpen: rows.some((row) => row.what === "question"),
            posts: rows
              .filter((row) => row.what === "post")
              .map(
                (row): PostDue => ({
                  review: row.review,
                  end: row.ends,
                  ...(row.tried_at === null ? {} : { triedAt: row.tried_at }),
                  ...(row.post_begun === row.ends ? { begun: true as const } : {}),
                  ...(row.post_round === 0 ? {} : { round: row.post_round }),
                  ...(row.owed_at === null ? {} : { owedAt: row.owed_at }),
                }),
              ),
            replies: rows.flatMap(
              (row): Array<QuestionReplyDue> =>
                // A post's row has no question.
                row.question !== null && row.owed_at !== null
                  ? [
                      {
                        review: row.review,
                        question: row.question,
                        withdrew: row.withdrew === 1,
                        owedAt: row.owed_at,
                        ...(row.tried_at === null ? {} : { triedAt: row.tried_at }),
                      },
                    ]
                  : [],
            ),
          })),
          wrap("list the posts and replies owed"),
        ),

        questionReplyTried: (review, question, now) =>
          Effect.andThen(
            naturals({ review, now }),
            sql`UPDATE review_questions SET reply_tried_at = ${now}
              WHERE review = ${review} AND id = ${question} AND reply_due = 1 RETURNING seq`,
          ).pipe(Effect.map(one), wrap("keep an answer's reply tried")),

        questionReplyDone: (review, question) =>
          Effect.andThen(
            naturals({ review }),
            sql`UPDATE review_questions SET reply_due = 0
              WHERE review = ${review} AND id = ${question} AND reply_due = 1 RETURNING seq`,
          ).pipe(Effect.map(one), wrap("settle an answer's reply")),

        questionRunsSince: (since) =>
          Effect.andThen(
            naturals({ since }),
            sql<{ n: number }>`SELECT count(*) AS n FROM review_attempts
              WHERE kind = 'answer' AND awaited_at >= ${since}`,
          ).pipe(
            Effect.map(([row]) => row?.n ?? 0),
            wrap("count the answer runs"),
          ),

        settleFindings: (id, outcomes, now) =>
          settle(id, outcomes, now).pipe(wrap("settle findings")),

        markThreaded: (id, ids, now) =>
          editFindings(id, now, (findings, status) =>
            Option.some([
              findings.map((f) => (ids.includes(f.finding.id) ? { ...f, threaded: true } : f)),
              status,
            ] as const),
          ).pipe(Effect.asVoid, wrap("mark findings threaded")),

        approveResolved: (id, now) =>
          editFindings(
            id,
            now,
            (findings, status, answered) =>
              status === "changes" && !answered
                ? Option.some([Review.dismissSentBack(findings), "approved"] as const)
                : Option.none(),
            // Its caller has seen nothing open on GitHub: nothing of its post is owed.
            "both",
          ).pipe(Effect.map(Option.isSome), wrap("approve a resolved review")),

        reviewsSince: (days, now) =>
          Effect.gen(function* () {
            yield* naturals({ days, now });
            return yield* records(
              yield* select(sql`created_at > ${now - days * DAY_MS}`, "id DESC"),
            );
          }).pipe(wrap("read recent reviews")),

        reviewsOfPrsSince: (days, now) =>
          Effect.gen(function* () {
            yield* naturals({ days, now });
            return yield* records(
              yield* select(
                sql`number IN (SELECT number FROM reviews GROUP BY number
                  HAVING min(created_at) > ${now - days * DAY_MS})`,
                "id DESC",
              ),
            );
          }).pipe(wrap("read the reviews of recent PRs")),
      });
    }),
  );
}
