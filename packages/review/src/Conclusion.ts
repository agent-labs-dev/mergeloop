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
// pass, and the worker's own gives its claim back a minute on; neither spends an attempt. Nothing
// is posted here: the post owed is the post's own step.
import { Review, type ReviewStatus } from "@mergeloop/core";
import type {
  ConcludeBy,
  ConcludeEnd,
  ReviewDone,
  ReviewRecord,
  ReviewStore,
} from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ended, judge, type Output } from "./Decide.ts";
import { keptEnd } from "./Deliveries.ts";
import {
  earlierOf,
  type PullNow,
  RETRY_AFTER_MS,
  said,
  type Taken,
  type Told,
  type Unreviewed,
  type worker,
} from "./Worker.ts";

/** What a review's conclusion came to. */
export type Concluded =
  /** Ended, with this status; its post owed. */
  | {
      readonly kind: "concluded";
      readonly review: number;
      readonly status: ReviewStatus.ReviewStatus;
    }
  /** Its PR pushed to, or no longer told to merge: dropped, nothing said, no post owed. */
  | { readonly kind: "stale"; readonly review: number }
  /** The store took nothing: its end was the conclusion's, or another's, already. */
  | { readonly kind: "lost"; readonly review: number }
  /** A read failed: its end stays due for the next pass. */
  | { readonly kind: "left due"; readonly review: number; readonly why: string }
  /** A read failed: the worker's own end, its claim given back a minute on, no attempt spent. */
  | { readonly kind: "waiting"; readonly review: number; readonly why: string };

/** What the delivery kept came to was not one the conclusion can read. */
export const UNREADABLE = "The run's result could not be read.";

export interface ConclusionDeps {
  readonly store: Pick<ReviewStore["Service"], "endsDue" | "review" | "reviewsOf" | "waitReview">;
  readonly pull: (pr: ReviewRecord["number"]) => Effect.Effect<PullNow, unknown>;
  readonly told: (pr: ReviewRecord["number"], now: PullNow) => Effect.Effect<Told, unknown>;
  /** Whom the review asks: the code owners of what it asks about, else the reviewers requested. */
  readonly asked: (
    pr: ReviewRecord["number"],
    now: PullNow,
    findings: ReadonlyArray<Review.Judged>,
  ) => Effect.Effect<ReadonlyArray<string>, unknown>;
  /**
   * Concludes review `r` (`concludeSaying`): its end and, where it ended, `line` on the PR's
   * activity, in one commit. Whether it concluded it.
   */
  readonly concluded: (
    r: ReviewRecord,
    by: ConcludeBy,
    end: ConcludeEnd,
    line: readonly [string, string] | undefined,
    now: number,
  ) => Effect.Effect<boolean, unknown>;
}

/** What a kept delivery's end is judged as: its findings, or why the agent did not review. */
export const outputOf = (kept: string): Output =>
  Option.match(keptEnd(kept), {
    onNone: () => ({ kind: "unreviewed", why: UNREADABLE, ranOut: Option.none() }),
    onSome: (e): Output => {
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
    },
  });

export const conclusion = (deps: ConclusionDeps) => {
  /** Review `r` concluded for `by` with `output`, the PR read as it is now first. */
  const conclude = (
    r: ReviewRecord,
    by: ConcludeBy,
    output: Output,
    refused: boolean,
    now: number,
  ): Effect.Effect<Concluded, unknown> =>
    Effect.gen(function* () {
      const read = yield* Effect.result(
        Effect.gen(function* () {
          const pull = yield* deps.pull(r.number);
          // A fork's head is its pull ref's, which its GraphQL lags behind: it is not checked.
          const moved = !pull.fork && pull.head !== r.headSha;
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
      if (read._tag === "Failure") {
        const why = said(read.failure);
        if (by.kind === "due") return { kind: "left due", review: r.id, why } as const;
        return (yield* deps.store.waitReview(r.id, by.claim, RETRY_AFTER_MS, now))
          ? ({ kind: "waiting", review: r.id, why } as const)
          : ({ kind: "lost", review: r.id } as const);
      }
      if (read.success === undefined)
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
      return (yield* deps.concluded(r, by, end, ended(done, done.status), now))
        ? ({ kind: "concluded", review: r.id, status: done.status } as const)
        : ({ kind: "lost", review: r.id } as const);
    });

  /** Every end a delivery handed on, oldest first, each concluded. */
  const concludeDue = (now: number): Effect.Effect<ReadonlyArray<Concluded>, unknown> =>
    Effect.gen(function* () {
      const out: Array<Concluded> = [];
      for (const e of yield* deps.store.endsDue) {
        const r = yield* deps.store.review(e.review);
        if (Option.isNone(r)) continue;
        out.push(yield* conclude(r.value, { kind: "due" }, outputOf(e.delivery), false, now));
      }
      return out;
    });

  /** The worker's own end of review `r`, under its claim. */
  const concludeOwn = (r: ReviewRecord, u: Unreviewed, now: number) =>
    conclude(
      r,
      { kind: "claim", claim: r.claim },
      { kind: "unreviewed", why: u.why, ranOut: Option.fromNullishOr(u.ranOut) },
      u.refused,
      now,
    );

  return { concludeDue, concludeOwn };
};

/**
 * One pass of the worker: every end due concluded first, so that a later review of the same PR
 * reads what they came to; then the next review taken, prepared and started, and concluded under
 * its claim where any of those ends it unreviewed.
 */
export const pass =
  (w: ReturnType<typeof worker>, c: ReturnType<typeof conclusion>) => (now: number) =>
    Effect.gen(function* () {
      const due = yield* c.concludeDue(now);
      const taken: Taken = yield* w.take(now);
      const prepared = taken.kind === "ready" ? yield* w.prepare(taken, now) : taken;
      const ran = prepared.kind === "asking" ? yield* w.start(prepared, now) : prepared;
      const own =
        ran.kind === "unreviewed"
          ? yield* c.concludeOwn(ran.review, ran.unreviewed, now)
          : undefined;
      return { due, ran, own };
    });
