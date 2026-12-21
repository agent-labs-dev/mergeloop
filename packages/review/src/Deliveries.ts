// The review worker's take of a delivered run of a review, over the store's (`attemptDelivered`):
// what the review's requester hands it of each delivery it owns. A delivery is matched by its
// attempt's record, never by the review's claim being that attempt: a run attached to under a
// later claim delivers under the earlier attempt it was sent as.
//
// What it comes to, as the Rust's run of a review reads a job's end: a head that moved drops the
// review for its newer head (stale); a failure outside the PR, or a provider that would not run
// the agent, runs it again later while it has attempts left; anything else (its findings, a
// limit it reached, a failure past its attempts) is the conclusion's to judge, post and say,
// handed on with the delivery kept on the attempt's row (`keptOf`, read back by `keptEnd`). One
// transaction concludes the attempt and does that to the review, before the requester acks it.
//
// An answer to a question is taken whole in its one transaction (`answerDelivered`): its answer
// kept, the finding withdrawn where its verdict says so, with the line that says it, and its reply
// owed, which the posts send. The verdict is read from the agent's whole text.
import { type PrNumber, Review, Verdict } from "@mergeloop/core";
import type {
  AnswerDelivered,
  AnswerTaken,
  DeliveryEnd,
  DeliveryTaken,
  ReviewStore,
} from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { withdrewKey } from "./Keys.ts";
import { ATTEMPTS, RETRY_AFTER_MS } from "./Worker.ts";

/** What a delivered review attempt came to, as the review's requester reads it. */
export const DeliveredEnd = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("reviewed"),
    output: Schema.Struct({ summary: Schema.String, findings: Schema.Array(Review.Finding) }),
  }),
  Schema.Struct({ kind: Schema.Literal("ranOut"), ranOut: Review.RanOut, why: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("outdated") }),
  Schema.Struct({ kind: Schema.Literal("unavailable"), why: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("failed"), why: Schema.String }),
]);
export type DeliveredEnd = typeof DeliveredEnd.Type;

/**
 * What a delivery keeps on its attempt's row: its end by its schema, the trunk its run was asked
 * against, its spend and its events.
 */
const Kept = Schema.Struct({
  ended: DeliveredEnd,
  trunk: Schema.String,
  metered: Schema.Unknown,
  events: Schema.Array(Schema.Unknown),
});

/** A kept delivery, as the conclusion reads it. */
export interface KeptEnd {
  readonly ended: DeliveredEnd;
  /** The branch the PR merged into when its run was asked. */
  readonly trunk: string;
}

/**
 * The delivery kept, as JSON: its end encoded by its schema, so that a finding's absent fields
 * read back as they were written; no spend written as none.
 */
export const keptOf = (
  ended: DeliveredEnd,
  trunk: string,
  metered: unknown,
  events: ReadonlyArray<unknown>,
) => JSON.stringify(Schema.encodeSync(Kept)({ ended, trunk, metered: metered ?? null, events }));

/** What a kept delivery came to; none where the text is not one `keptOf` wrote. */
export const keptEnd = (kept: string): Option.Option<KeptEnd> =>
  Option.map(Schema.decodeUnknownOption(Schema.fromJsonString(Kept))(kept), (k) => ({
    ended: k.ended,
    trunk: k.trunk,
  }));

/** What a delivery does to its review, where the review still waits on it. */
export const endOf = (d: DeliveredEnd): DeliveryEnd => {
  switch (d.kind) {
    case "outdated":
      return { kind: "stale" };
    // Every failure of a run is retried, whatever its text says: a missing key is caught before a
    // run starts, as the Rust's was, and no failure a run delivers is told apart by its text.
    case "unavailable":
    case "failed":
      return { kind: "retry", error: d.why, after: RETRY_AFTER_MS, below: ATTEMPTS };
    case "reviewed":
    case "ranOut":
      return { kind: "conclude" };
  }
};

/** What a delivered answer ended in, as the review's requester reads it. */
export type AnswerEnd =
  | { readonly kind: "answered"; readonly text: string }
  | { readonly kind: "unavailable"; readonly why: string }
  | { readonly kind: "failed"; readonly why: string };

/** An answer's end as the store takes it: its verdict read from the whole text. */
export const answerDeliveredOf = (ended: AnswerEnd): AnswerDelivered =>
  ended.kind === "answered"
    ? { kind: "answered", text: ended.text, withdraws: Verdict.withdraws(ended.text) }
    : { kind: "failed", why: ended.why };

/** The review's deliveries, as the review's requester hands them over. */
export const reviewDeliveriesOf = (
  store: Pick<ReviewStore["Service"], "attemptDelivered" | "answerDelivered">,
  /** The PR's activity, written in the delivery's own transaction. */
  record: (
    pr: PrNumber,
    kind: string,
    message: string,
    now: number,
    key: string,
  ) => Effect.Effect<unknown, unknown>,
  /**
   * What a delivery that makes work due also does (`also`), in one transaction with it (`inOne`):
   * taken as due, or its review put back to try again. The server arms the alarm that takes it
   * up. By default, nothing.
   */
  due: {
    readonly also: Effect.Effect<void, unknown>;
    readonly inOne: <A, E>(self: Effect.Effect<A, E>) => Effect.Effect<A, unknown>;
  } = { also: Effect.void, inOne: (self) => self },
) => ({
  /**
   * Review `review`'s attempt `attempt`, of `head`, delivered: concluded, `kept` (the delivery,
   * JSON) on its row. Not awaited where the store records no such attempt: then nothing is written.
   */
  reviewed: (
    named: { readonly review: number; readonly attempt: number },
    d: DeliveredEnd,
    head: string,
    kept: string,
  ): Effect.Effect<"concluded" | "not awaited", unknown> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const at = { review: named.review, kind: "review", attempt: named.attempt } as const;
      const taken: DeliveryTaken = yield* due.inOne(
        Effect.tap(store.attemptDelivered(at, head, kept, endOf(d), now), (t) =>
          t === "due" || t === "retried" ? due.also : Effect.void,
        ),
      );
      if (taken === "not awaited") return "not awaited" as const;
      if (taken === "unchanged")
        yield* Effect.logInfo(
          "a review's delivery concluded its attempt and changed nothing of the review: it no longer waits on that run",
        ).pipe(Effect.annotateLogs({ review: named.review, attempt: named.attempt }));
      return "concluded" as const;
    }),
  /**
   * Question `question` of review `review`, its attempt `attempt`, delivered: taken whole, `kept`
   * (the delivery, JSON) on its attempt's row; its reply owed, which arms the alarm. Not awaited
   * where the store records no such attempt: then nothing is written.
   */
  answered: (
    named: {
      readonly pr: number;
      readonly review: number;
      readonly question: string;
      readonly attempt: number;
    },
    ended: AnswerEnd,
    kept: string,
  ): Effect.Effect<"concluded" | "not awaited", unknown> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const at = {
        review: named.review,
        kind: "answer",
        question: named.question,
        attempt: named.attempt,
      } as const;
      const taken: AnswerTaken = yield* due.inOne(
        Effect.tap(store.answerDelivered(at, answerDeliveredOf(ended), kept, now), (t) =>
          t.kind === "withdrew"
            ? Effect.andThen(
                record(
                  named.pr as PrNumber,
                  "review-withdrew",
                  `withdrew ${t.finding} on the author's reply`,
                  now,
                  withdrewKey(named.review, named.question),
                ),
                due.also,
              )
            : t.kind === "answered"
              ? due.also
              : Effect.void,
        ),
      );
      if (taken.kind === "not awaited") return "not awaited" as const;
      return "concluded" as const;
    }),
});
