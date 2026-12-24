// The review worker's conclusion of a review, as the Rust's `conclude` (`crates/mergepatrol/src/
// review.rs`) ends one: the PR read again as reviewed (`as_reviewed`), and stale where it moved;
// else the run's result judged by the repo's bars (`judge`), whom it asks found (`askees`), and
// the review ended with what earlier reviews it settles, its activity line and its post owed, in
// one commit of the store's (`concludeReview`).
//
// Two ends are concluded so: the ones a delivery handed on (`endsDue`), drained oldest first
// before the worker takes a review (`pass`), whatever the review's claim; and the worker's own
// (`unreviewed`: refused, no key, a carried limit, attempts spent), under its claim, yielding to
// an end due. A read of GitHub that fails concludes nothing: an end due stays due for the next
// pass, and the worker's own gives its claim back a minute on, or until a limit lifts; neither
// spends an attempt. One end
// that fails leaves the others to go on; GitHub's rate limit, or the calls' budget spent, stops
// the pass, which says when the limit lifts. Nothing is posted here: the post owed is the post's
// own step.
import { Review, ReviewStatus } from "@mergeloop/core";
import { GitHubNotFound } from "@mergeloop/github";
import {
  type ConcludeBy,
  type ConcludeEnd,
  type EndDue,
  type EndSaid,
  type ReviewDone,
  type ReviewRecord,
  type ReviewStore,
  StoreError,
} from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { AnswerOutcome } from "./Answers.ts";
import { ended, heldLine, judge, type Output } from "./Decide.ts";
import { type DeliveredEnd, keptEnd } from "./Deliveries.ts";
import { endSaid } from "./Keys.ts";
import type { QuestionTaken } from "./Questions.ts";
import type { ReplyOutcome } from "./Replies.ts";
import type { PostOutcome } from "./Sending.ts";
import {
  earlierOf,
  HELD_FOR_MS,
  type Limit,
  limitOf,
  limitWait,
  type PullNow,
  RETRY_AFTER_MS,
  requestsSoFar,
  said,
  spared,
  type Taken,
  type Told,
  type Unreviewed,
  type worker,
} from "./Worker.ts";

/** What a review's conclusion came to. */
export type Concluded =
  /**
   * Ended, with this status; its post owed. `limited`: given up on GitHub's rate limit, or the
   * calls' budget spent, which still holds: the pass goes no further, as on any limit.
   */
  | {
      readonly kind: "concluded";
      readonly review: number;
      readonly status: ReviewStatus.ReviewStatus;
      readonly limited?: Option.Option<number>;
    }
  /**
   * Its PR pushed to, merging into another trunk than its run was asked against, no longer told
   * to merge, or no longer there: dropped, nothing said, no post owed.
   */
  | { readonly kind: "stale"; readonly review: number }
  /** The store took nothing: its end was the conclusion's, or another's, already. */
  | { readonly kind: "lost"; readonly review: number; readonly limited?: Option.Option<number> }
  /** A read or a write failed, saying why: its end stays due for the next pass. */
  | { readonly kind: "left due"; readonly review: number; readonly why: string }
  /** A read failed, saying why: the worker's own end, its claim given back a minute on. */
  | { readonly kind: "waiting"; readonly review: number; readonly why: string }
  /**
   * GitHub's rate limit, or the calls' budget spent: no end written (the worker's own end gives
   * its claim back until the limit lifts, `limitWait`), and the pass goes no further. When the
   * limit lifts, where GitHub said.
   */
  | { readonly kind: "limited"; readonly review: number; readonly until: Option.Option<number> };

/** What the delivery kept came to was not one the conclusion can read. */
export const UNREADABLE = "The run's result could not be read.";

/**
 * How long an end due is tried: past it, its next failed or limited try is its last. The same
 * day as a review's wait to start (`HELD_FOR_MS`), and as a post's (`POST_OWED_MS`): no wait on
 * GitHub's limits is longer.
 */
export const END_DUE_MS = HELD_FOR_MS;
/** The wait after an end due's first failed try; each later one doubles the one before. */
export const END_RETRY_MS = 60 * 1000;

/** An end due given up, its reads failing past `END_DUE_MS`: and its last failure. */
export const unconcluded = (why: string): string =>
  heldLine({ ran: true, by: "reads", hours: END_DUE_MS / 3_600_000, last: why });

/**
 * An end given up, held past its bound by GitHub's limits, or by MergeLoop's own request budget
 * (`by`): its run finished (`ran`), or not.
 */
export const limitHeld = (ran: boolean, by: Limit["by"] = "github"): string =>
  heldLine({ ran, by: by === "github" ? "limits" : "budget", hours: END_DUE_MS / 3_600_000 });

export interface ConclusionDeps {
  readonly store: Pick<
    ReviewStore["Service"],
    "endsDue" | "endTried" | "review" | "reviewsOf" | "waitReview" | "waitingSince"
  >;
  readonly pull: (pr: ReviewRecord["number"]) => Effect.Effect<PullNow, unknown>;
  readonly told: (pr: ReviewRecord["number"], now: PullNow) => Effect.Effect<Told, unknown>;
  /** Whom the review asks: the code owners of what it asks about, else the reviewers requested. */
  readonly asked: (
    pr: ReviewRecord["number"],
    now: PullNow,
    findings: ReadonlyArray<Review.Judged>,
  ) => Effect.Effect<ReadonlyArray<string>, unknown>;
  /**
   * Concludes review `r` (`concludeSaying`): its end and, where it ended, `said` on the PR's
   * activity, in one commit. Whether it concluded it. The line's key names this end by its count
   * (`r.ends + 1`, built by `endSaid`), never the claim: the PR's events keep one line by key,
   * so a second end after an author's retry would otherwise say nothing.
   */
  readonly concluded: (
    r: ReviewRecord,
    by: ConcludeBy,
    end: ConcludeEnd,
    said: EndSaid | undefined,
    now: number,
  ) => Effect.Effect<boolean, unknown>;
}

/** What a kept delivery's end is judged as: its findings, or why the agent did not review. */
export const outputOf = (e: DeliveredEnd): Output => {
  switch (e.kind) {
    case "reviewed":
      return { kind: "reviewed", summary: e.output.summary, findings: e.output.findings };
    case "ranOut":
      return { kind: "unreviewed", why: e.why, ranOut: Option.some(e.ranOut) };
    // A moved head is never due: its delivery dropped the review then.
    case "outdated":
      return { kind: "unreviewed", why: UNREADABLE, ranOut: Option.none() };
    case "unavailable":
    case "failed":
      return { kind: "unreviewed", why: e.why, ranOut: Option.none() };
  }
};

/** The budget an output says ran out: known whatever becomes of its conclusion. */
const ranOutOf = (output: Output): ReviewDone["ranOut"] =>
  output.kind === "unreviewed" ? output.ranOut : Option.none();

export { limitOf };

export const conclusion = (deps: ConclusionDeps) => {
  /**
   * Review `r` ended failed for `by`, saying `why`, with nothing read: given up past its bound,
   * refused as it was (`refused`), its budget run out as it was known to be (`ranOut`), and on a
   * limit that still holds, `limited`.
   */
  const giveUp = (
    r: ReviewRecord,
    by: ConcludeBy,
    why: string,
    refused: boolean,
    ranOut: ReviewDone["ranOut"],
    now: number,
    limited?: Option.Option<number>,
  ) =>
    Effect.gen(function* () {
      const done: ReviewDone = {
        refused,
        ranOut,
        status: "failed",
        error: Option.some(why),
        summary: "",
        findings: [],
        asked: [],
      };
      const end: ConcludeEnd = { kind: "done", done, settles: [] };
      const held = limited === undefined ? {} : { limited };
      return (yield* deps.concluded(r, by, end, endSaid(r, ended(done, "failed")), now))
        ? ({ kind: "concluded", review: r.id, status: "failed", ...held } as const)
        : ({ kind: "lost", review: r.id, ...held } as const);
    });

  /**
   * Review `r` concluded for `by` with `output`, the PR read as it is now first; `trunk`, the
   * one its run was asked against, where it ran. A limit at or past `bound` is its last: given
   * up; so is the worker's own end's failed read. The store's failure is the store's: it fails the
   * conclusion, nothing kept.
   */
  const conclude = (
    r: ReviewRecord,
    by: ConcludeBy,
    output: Output,
    refused: boolean,
    now: number,
    bound: number | undefined,
    from: number,
    trunk?: string,
  ): Effect.Effect<Concluded, unknown> =>
    Effect.gen(function* () {
      const read = yield* Effect.result(
        Effect.gen(function* () {
          const pull = yield* deps.pull(r.number);
          // A fork's head is its pull ref's, which its GraphQL lags behind: it is not checked.
          // A PR merging into another trunk than its run read the diff against, or than its
          // review was made for, is moved too.
          const moved =
            (!pull.fork && pull.head !== r.headSha) ||
            (trunk !== undefined && pull.trunk !== trunk) ||
            !ReviewStatus.answersFor(r, pull.trunk);
          const told = moved ? undefined : yield* deps.told(r.number, pull);
          if (told === undefined || !told.requested) return undefined;
          const all = yield* deps.store.reviewsOf(r.number, Number.MAX_SAFE_INTEGER);
          const earlier = earlierOf(r, all);
          const judged = judge(told.bars, output, earlier);
          // Whom it asks, where it asks a human or failed: as the Rust's `judge` finds them.
          const asks = judged.status === "asks" || judged.status === "failed";
          const asked = asks ? yield* deps.asked(r.number, pull, judged.findings) : [];
          return { judged, asked, earlier };
        }),
      );
      if (read._tag === "Failure" && read.failure instanceof StoreError)
        return yield* Effect.fail(read.failure);
      // GitHub has no such PR, its repo and the App reached: it is gone, never coming back.
      const gone =
        read._tag === "Failure" &&
        read.failure instanceof GitHubNotFound &&
        read.failure.pr === r.number;
      if (read._tag === "Failure" && !gone) {
        const why = said(read.failure);
        const limit = limitOf(read.failure);
        const past = bound !== undefined && now >= bound;
        const ranOut = ranOutOf(output);
        // Past twice its day, met by any limit, it ends: `spared` holds the budget no longer.
        const twice = bound !== undefined && now >= bound + END_DUE_MS;
        if (Option.isSome(limit) && past && !spared(limit.value, from, twice)) {
          const gave = yield* Effect.result(
            giveUp(
              r,
              by,
              limitHeld(by.kind === "due", limit.value.by),
              refused,
              ranOut,
              now,
              limit.value.until,
            ),
          );
          if (gave._tag === "Success") return gave.success;
          // The give-up not kept: the review stays as it was, and the limit it met is still told.
          yield* Effect.logWarning(
            "a review given up on a limit could not be ended: the limit still stops the pass",
          ).pipe(Effect.annotateLogs({ review: r.id, why: said(gave.failure) }));
          return { kind: "limited", review: r.id, until: limit.value.until } as const;
        }
        // The worker's own end: its own reason stands, and that GitHub could not be read.
        if (Option.isNone(limit) && by.kind === "claim" && past)
          return yield* giveUp(
            r,
            by,
            heldLine({
              ran: false,
              by: "reads",
              hours: END_DUE_MS / 3_600_000,
              last: why,
              ...(output.kind === "unreviewed" ? { reason: output.why } : {}),
            }),
            refused,
            ranOut,
            now,
          );
        // The worker's own end waits out the limit as the worker's pause does; the limit is told
        // whether or not the store keeps that wait.
        if (Option.isSome(limit)) {
          if (by.kind === "claim") {
            const kept = yield* Effect.result(
              deps.store.waitReview(r.id, by.claim, limitWait(limit.value.until, now), now),
            );
            if (kept._tag === "Failure")
              yield* Effect.logWarning(
                "a review's wait on a limit could not be kept: the limit still stops the pass",
              ).pipe(Effect.annotateLogs({ review: r.id, why: said(kept.failure) }));
          }
          return { kind: "limited", review: r.id, until: limit.value.until } as const;
        }
        // Else a minute.
        const given =
          by.kind === "due" || (yield* deps.store.waitReview(r.id, by.claim, RETRY_AFTER_MS, now));
        if (by.kind === "due") return { kind: "left due", review: r.id, why } as const;
        return given
          ? ({ kind: "waiting", review: r.id, why } as const)
          : ({ kind: "lost", review: r.id } as const);
      }
      if (read._tag === "Failure" || read.success === undefined)
        return (yield* deps.concluded(r, by, { kind: "stale" }, undefined, now))
          ? ({ kind: "stale", review: r.id } as const)
          : ({ kind: "lost", review: r.id } as const);
      const { judged, asked, earlier } = read.success;
      const done: ReviewDone = { ...judged, refused, asked: [...asked] };
      const found = done.findings.map((f) => f.finding);
      // What it says of each earlier review's open findings, as the Rust's `settle_earlier`.
      const settles = earlier
        .map((e) => [e.id, Review.settledBy(e.findings, e.answers, found)] as const)
        .filter(([, outcomes]) => outcomes.length > 0);
      const end: ConcludeEnd = { kind: "done", done, settles };
      return (yield* deps.concluded(r, by, end, endSaid(r, ended(done, done.status)), now))
        ? ({ kind: "concluded", review: r.id, status: done.status } as const)
        : ({ kind: "lost", review: r.id } as const);
    });

  /**
   * End due `e` of review `r`, left due by a failed try at `now`: tried again after a minute, each
   * later wait double the one before, never past `END_DUE_MS` from when it became due; a try at
   * or past that bound was its last, and the review ends failed, saying so.
   */
  const leftDue = (
    r: ReviewRecord,
    e: EndDue,
    out: Extract<Concluded, { readonly kind: "left due" }>,
    ranOut: ReviewDone["ranOut"],
    now: number,
  ) =>
    Effect.gen(function* () {
      const bound = e.concludedAt + END_DUE_MS;
      if (now >= bound)
        return yield* giveUp(
          r,
          { kind: "due", attempt: e.attempt },
          unconcluded(out.why),
          false,
          ranOut,
          now,
        );
      const wait = Option.match(e.wait, {
        onNone: () => END_RETRY_MS,
        onSome: (w) => Math.min(2 * w, END_DUE_MS),
      });
      yield* deps.store.endTried(r.id, e.attempt, wait, Math.min(now + wait, bound));
      return out;
    });

  /** End due `e` of review `r`, concluded; one whose kept delivery cannot be read, warned of. */
  const concludeEnd = (r: ReviewRecord, e: EndDue, now: number) =>
    Effect.gen(function* () {
      // Where the wake's requests stood as this end began (`spared`).
      const from = yield* requestsSoFar;
      const kept = keptEnd(e.delivery);
      const output: Output = Option.match(kept, {
        onNone: () => ({ kind: "unreviewed", why: UNREADABLE, ranOut: Option.none() }),
        onSome: (k) => outputOf(k.ended),
      });
      const trunk = Option.getOrUndefined(Option.map(kept, (k) => k.trunk));
      // Taken for the attempt whose end it read: one concluded meanwhile, by another, is lost.
      const out = yield* conclude(
        r,
        { kind: "due", attempt: e.attempt },
        output,
        false,
        now,
        e.concludedAt + END_DUE_MS,
        from,
        trunk,
      );
      if (out.kind === "left due") return yield* leftDue(r, e, out, ranOutOf(output), now);
      // Said once, where the store took the failed end it came to, not one given up on a limit.
      if (Option.isNone(kept) && out.kind === "concluded" && out.limited === undefined)
        yield* Effect.logWarning(
          "a review's delivery kept could not be read: the review ended failed, saying so",
        ).pipe(Effect.annotateLogs({ review: r.id, attempt: e.attempt }));
      return out;
    });

  /**
   * Every end a delivery handed on, oldest first, each concluded. One that fails is left due and
   * the next goes on; a rate limit, or the calls' budget spent, stops them.
   */
  const concludeDue = (now: number): Effect.Effect<ReadonlyArray<Concluded>, unknown> =>
    Effect.gen(function* () {
      const out: Array<Concluded> = [];
      for (const e of yield* deps.store.endsDue(now)) {
        const one = yield* Effect.result(
          Effect.flatMap(deps.store.review(e.review), (r) =>
            Option.isNone(r) ? Effect.succeed(undefined) : concludeEnd(r.value, e, now),
          ),
        );
        if (one._tag === "Failure") {
          const why = said(one.failure);
          yield* Effect.logWarning("a review's end due could not be concluded: it stays due").pipe(
            Effect.annotateLogs({ review: e.review, attempt: e.attempt, why }),
          );
          out.push({ kind: "left due", review: e.review, why });
          continue;
        }
        if (one.success === undefined) continue;
        out.push(one.success);
        if (heldBy(one.success) !== undefined) break;
      }
      return out;
    });

  /**
   * The worker's own end of review `r`, under its claim. Its run never started: a limit a day
   * after the review last began waiting to start (`waitingSince`) is its last, as at the start,
   * and so is a failed read: its own reason stands, saying GitHub could not be read. Before that,
   * a failed read gives its claim back a minute on, each time: nothing stored says how long the
   * last wait was.
   */
  const concludeOwn = (r: ReviewRecord, u: Unreviewed, now: number, from = 0) =>
    Effect.gen(function* () {
      const since = yield* deps.store.waitingSince(r.id);
      return yield* conclude(
        r,
        { kind: "claim", claim: r.claim },
        { kind: "unreviewed", why: u.why, ranOut: Option.fromNullishOr(u.ranOut) },
        u.refused,
        now,
        Option.getOrUndefined(Option.map(since, (t) => t + HELD_FOR_MS)),
        from,
      );
    });

  return { concludeDue, concludeOwn };
};

/**
 * The limit an outcome says still holds: a limit met (`until`), or one an end was given up on
 * (`limited`); undefined where none.
 */
const heldBy = (o: {
  readonly kind: string;
  readonly until?: unknown;
  readonly limited?: Option.Option<number>;
}): Option.Option<number> | undefined =>
  o.kind === "limited" ? (o.until as Option.Option<number>) : o.limited;

/** A pass stopped by `limited` before its take: nothing ran, no review nor question taken. */
const stoppedAt = <D, P, R>(due: D, posts: P, replies: R, limited: Option.Option<number>) => ({
  due,
  posts,
  replies,
  limited,
  ran: undefined,
  own: undefined,
  question: undefined,
});

/**
 * One pass of the worker: every end due concluded first, so that a later review of the same PR
 * reads what they came to; then every post owed sent (`sendDue`), so a review's post goes before
 * the next review of its PR is taken; then people's replies in its threads taken (`replies`), so
 * an answer lands before the next take reads the PR's reviews; then the next review taken, prepared and started, and
 * concluded under its claim where any of those ends it unreviewed; where there was none, a
 * question taken (`questions`). A rate limit, or the calls'
 * budget spent, answers `limited`, saying when the limit lifts where GitHub said, from whichever
 * part met it, and nothing after that part runs: on an end due or a post it stops the pass before
 * it takes a review, so no attempt is spent against it; on the worker's own end its claim is given
 * back. A read that fails otherwise answers none. Each part's outcomes are answered as they came.
 */
export const pass =
  (
    w: ReturnType<typeof worker>,
    c: ReturnType<typeof conclusion>,
    posts: (now: number) => Effect.Effect<ReadonlyArray<PostOutcome | AnswerOutcome>, unknown>,
    replies: (now: number) => Effect.Effect<ReadonlyArray<ReplyOutcome>, unknown> = () =>
      Effect.succeed([]),
    questions: (now: number) => Effect.Effect<QuestionTaken, unknown> = () =>
      Effect.succeed({ kind: "none" }),
  ) =>
  (now: number) =>
    Effect.gen(function* () {
      const due = yield* c.concludeDue(now);
      const stopped = due.map(heldBy).find((h) => h !== undefined);
      if (stopped !== undefined) return stoppedAt(due, [], [], stopped);
      const sent = yield* posts(now);
      const held = sent.map(heldBy).find((h) => h !== undefined);
      if (held !== undefined) return stoppedAt(due, sent, [], held);
      // People's replies in the review's threads, once its posts are sent: a thread is there.
      const heard = yield* replies(now);
      const limit = heard.map(heldBy).find((h) => h !== undefined);
      if (limit !== undefined) return stoppedAt(due, sent, heard, limit);
      // The take, its prep, its start and its own end, one unit: begun where the wake stands now.
      const from = yield* requestsSoFar;
      const taken: Taken = yield* w.take(now, from);
      const prepared = taken.kind === "ready" ? yield* w.prepare(taken, now, from) : taken;
      const ran = prepared.kind === "asking" ? yield* w.start(prepared, now, from) : prepared;
      const own =
        ran.kind === "unreviewed"
          ? yield* c.concludeOwn(ran.review, ran.unreviewed, now, from)
          : undefined;
      // A question, only where no review was there to take: one a pass.
      const question = ran.kind === "none" ? yield* questions(now) : undefined;
      // The take's reads on a limit, or the worker's own end on one, say so too, for the wake to
      // wait it out.
      return {
        due,
        posts: sent,
        replies: heard,
        limited:
          (own === undefined ? undefined : heldBy(own)) ??
          heldBy(ran) ??
          (question === undefined ? undefined : heldBy(question)),
        ran,
        own,
        question,
      };
    });
