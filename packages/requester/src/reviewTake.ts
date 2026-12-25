// The review requester's take of a delivered attempt: a review's, or an answer's to one of its
// questions. Its consumer (`reviewConsumer`) is the queue's own (`consumer`), over the review's
// front, built with `REVIEW_TAG`: what is read, what is left, what is gone, what fails and when a
// delivery is acked are the one set of rules both requesters keep.
//
// A delivery is the review's when it names the review's tag, installation and repository and an
// id the review makes, of the task the id names (`reviewDeliveryOf`); any other is left unacked
// ("leave"), for its own requester. The review's own is handed whole to the review worker's store,
// with what it came to as `review.ts` decides it (`reviewEnded`, `answerEnded`), in one call: the
// store concludes it where it records that attempt as awaited, keeping its spend and events with
// it. Concluded, or not awaited (dropped, as the queue's rule drops one: `dropped`), it is acked; a
// store that fails fails the take, nothing is acked, and the runner tells it again.
//
// Once the store has taken a delivery, the run's spend is written from the proxy's record, as a
// queue job's is (`adapter.ts`), once per run and attempt; a run whose agent the provider would
// not run then has its fair-use count taken back, which billing judges by that record. A write or
// a take-back that fails leaves the delivery unacked; told again, the store finds its attempt
// concluded and changes nothing, the spend is there already, and the take-back is made again.
//
// The store's side is the review worker's: its contract is here, its take on the port.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type Consumer, consumer, dropped } from "./consumer.ts";
import { type Delivered, ownedBy, type RunnerPort, type Taken, type Who } from "./contract.ts";
import type { History, RunCounts } from "./queueJob.ts";
import { type Place, runKeyOf } from "./request.ts";
import { notRun } from "./result.ts";
import {
  type AnswerEnded,
  answerEnded,
  fromReviewId,
  type Named,
  REVIEW_TAG,
  type ReviewEnded,
  reviewDeliveryOf,
  reviewEnded,
  reviewIdOf,
} from "./review.ts";

/** What the store made of a delivered attempt: it concluded it, or it records no such attempt. */
export type Concluded = "concluded" | "not awaited";

/**
 * The review worker's side of a delivery, one call per kind. Each, in one transaction:
 * - checks that the store records this very attempt as awaited (by `named`, never by the
 *   review's claim: a run attached to under a later claim delivers under its own attempt);
 * - if it does, concludes it, keeping the delivery's spend and events (`metered`, `ran.events`)
 *   with it, so that no copy of the delivery concludes it again, and does to the review or
 *   question what the delivery comes to;
 * - if it does not, writes nothing: "not awaited".
 *
 * It answers only once that is durable. What it then posts to GitHub goes out from what it
 * committed, never before.
 *
 * Whoever starts a review job: records the attempt as awaited before `start` is called, as a job
 * can be told before `start` returns (a moved head ends it at once), and never uses a name again
 * for another attempt.
 */
export interface ReviewStore {
  readonly reviewed: (
    named: Extract<Named, { kind: "review" }>,
    ended: ReviewEnded,
    d: Delivered,
  ) => Effect.Effect<Concluded, unknown>;
  readonly answered: (
    named: Extract<Named, { kind: "answer" }>,
    ended: AnswerEnded,
    d: Delivered,
  ) => Effect.Effect<Concluded, unknown>;
}

export interface ReviewTakeDeps {
  readonly place: Place;
  /** The review's front, built with `REVIEW_TAG`. */
  readonly runner: RunnerPort;
  readonly store: ReviewStore;
  /** Its runs' counts, as the start counted them (`askCounted`). */
  readonly runs: RunCounts;
  /** Where each run's spend is written, as a queue job's is; billing judges a take-back by it. */
  readonly history: Pick<History, "spent">;
  /** The repository's node id, a run's key's first part. */
  readonly repoNodeId: Effect.Effect<string, unknown>;
  /** Whether the repository is private, read only for a run not run. */
  readonly isPrivate: Effect.Effect<boolean, unknown>;
}

/** The review requester's take: whether a job is its own, and what it makes of a delivery. */
export const reviewTake = (deps: ReviewTakeDeps) => {
  if (deps.runner.tag !== REVIEW_TAG) throw new Error("the review's front is built with its tag");
  const { place, store } = deps;
  /** Whether `who` can be a job the review asked for: its tag, place, and an id it makes. */
  const started = (who: Who): boolean =>
    ownedBy(REVIEW_TAG, place, who) && fromReviewId(who.requesterId) !== undefined;
  /**
   * What run `named` spent, written from the proxy's record under the run's key, as a queue job's
   * is, a private repo's too; then, a run the provider would not run, its count taken back, which
   * billing judges by that record (a private repo's counted nothing).
   */
  const kept = (named: Named, d: Delivered) =>
    Effect.gen(function* () {
      // Nothing to write and nothing to take back: its key, and the node id it needs, not read.
      if (d.metered === null && !notRun(d)) return;
      const run = runKeyOf(yield* deps.repoNodeId, reviewIdOf(named));
      if (d.metered !== null)
        yield* deps.history.spent({
          jobKey: run,
          attempt: d.attempt,
          pr: named.pr,
          task: "review",
          effort: d.request.settings.effort,
          metered: d.metered,
          events: d.ran?.events ?? [],
        });
      if (notRun(d)) yield* deps.runs.takenBack(run, yield* deps.isPrivate, "not run");
    });
  const delivered = (d: Delivered): Effect.Effect<Taken, unknown> =>
    Effect.gen(function* () {
      const named = Option.getOrUndefined(reviewDeliveryOf(place, d));
      // Never acked here: its own requester is to have it.
      if (named === undefined) return "leave" as const;
      const made =
        named.kind === "review"
          ? yield* store.reviewed(named, reviewEnded(d), d)
          : yield* store.answered(named, answerEnded(d), d);
      if (made === "not awaited")
        return yield* dropped(d, "no attempt of its review is awaited by that name: nothing kept");
      yield* kept(named, d);
      return "ack" as const;
    });
  return { started, delivered };
};

/** The review requester's consumer of the runner's messages: the queue's, over the review's take. */
export const reviewConsumer = (deps: ReviewTakeDeps): Consumer =>
  consumer({ runner: deps.runner, ...reviewTake(deps) });
