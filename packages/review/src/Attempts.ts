// The review worker's record of the runs it sends, over the store's (`ReviewStore`'s attempts):
// what the review's requester reads and writes of a run's attempts (`ReviewStartDeps`), by the
// names it gives them. A run's attempts are its own review's, or its own question's: an answer's
// run is never taken for a review's, nor one question's for another's.
import type { ReviewAttempt, ReviewStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

/**
 * A record or a forget of an attempt its run's claim no longer holds: that start's claim is over.
 * Tagged as the review's requester tags a start under a claim that is over, so the port says both
 * alike.
 */
export class AttemptClaimOver extends Data.TaggedError("ClaimOver")<{ readonly reason: string }> {}

/** A run's attempt, as the review's requester names it. */
export type AttemptNamed =
  | {
      readonly kind: "review";
      readonly pr: number;
      readonly review: number;
      readonly attempt: number;
    }
  | {
      readonly kind: "answer";
      readonly pr: number;
      readonly review: number;
      readonly question: string;
      readonly attempt: number;
    };

const attemptOf = (n: AttemptNamed): ReviewAttempt =>
  n.kind === "review"
    ? { review: n.review, kind: "review", attempt: n.attempt }
    : { review: n.review, kind: "answer", question: n.question, attempt: n.attempt };

/** Whose run an attempt is, as a failure says it. */
const whose = (n: AttemptNamed) => (n.kind === "review" ? "the review" : "the answer");

const sameRun = (a: ReviewAttempt, n: AttemptNamed) =>
  a.kind === n.kind && (a.kind === "review" || (n.kind === "answer" && a.question === n.question));

/** The review's attempts, as the review's requester reads and writes them. */
export const reviewAttemptsOf = (
  store: Pick<
    ReviewStore["Service"],
    | "attemptAwaited"
    | "attemptForgotten"
    | "attemptConcluded"
    | "isAttemptAwaited"
    | "attemptsAwaiting"
    | "attemptHolds"
  >,
) => ({
  /**
   * Attempt `named` awaited, before it is sent; or, none, awaited no more where it never began.
   * One its review no longer runs under fails: nothing is sent for a claim that is over.
   */
  awaited: (named: AttemptNamed, requesterId: string | undefined) =>
    requesterId === undefined
      ? Effect.asVoid(store.attemptForgotten(attemptOf(named), named.attempt))
      : Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.flatMap(store.attemptAwaited(attemptOf(named), now), (recorded) =>
            recorded
              ? Effect.void
              : Effect.fail(
                  new AttemptClaimOver({
                    reason: `${whose(named)} no longer runs under this attempt`,
                  }),
                ),
          ),
        ),
  isAwaited: (named: AttemptNamed) => store.isAttemptAwaited(attemptOf(named)),
  /** Whether `named` is still its review's (or its question's) current claim. */
  holds: (named: AttemptNamed) => store.attemptHolds(attemptOf(named)),
  /** The same run's earlier attempts awaited, a lower attempt each, oldest first. */
  awaiting: (named: AttemptNamed) =>
    Effect.map(store.attemptsAwaiting(named.review), (all) =>
      all
        .map((r) => r.attempt)
        .filter((a) => sameRun(a, named) && a.attempt < named.attempt)
        .map(
          (a): AttemptNamed =>
            a.kind === "review"
              ? { kind: "review", pr: named.pr, review: a.review, attempt: a.attempt }
              : {
                  kind: "answer",
                  pr: named.pr,
                  review: a.review,
                  question: a.question,
                  attempt: a.attempt,
                },
        ),
    ),
  /** An earlier attempt whose count was taken back, forgotten under the start of `by`. */
  forgotten: (earlier: AttemptNamed, by: AttemptNamed) =>
    Effect.flatMap(store.attemptForgotten(attemptOf(earlier), by.attempt), (gone) =>
      gone
        ? Effect.void
        : Effect.fail(
            new AttemptClaimOver({
              reason: `${whose(by)} could not forget an earlier attempt: its claim is over`,
            }),
          ),
    ),
  /** An attempt the runner gave up telling, concluded with nothing delivered. */
  concluded: (named: AttemptNamed) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.asVoid(store.attemptConcluded(attemptOf(named), now)),
    ),
});
