// The review requester's start of a run: a review's attempt, or an answer's to one of its
// questions, by the rules the queue's own runs keep. First the runner is asked whether it holds
// the attempt (`heldOf`, as a one-PR job's start asks): held, the start attaches to it, counting
// and sending nothing; still being taken, not yet; and where the runner cannot say while the
// attempt is already awaited (a start sent before, its answer maybe lost), not yet, its count and
// its record kept. Only where it holds none is it asked (`askCounted`): recorded as awaited first,
// by the review worker's store (`awaited`), as a job can be told before its start returns, so no
// count stands without its record; then counted, by the run's key; then sent. A start that certainly never began (the runner refused it,
// for now or for good, or could not be found) has its count taken back and its attempt awaited no
// more. A request the runner would not take (`Built`) is not made: nothing is counted, recorded
// or sent.
//
// A run the runner gave up telling (`Undeliverable`: a day of deliveries never acked) has ended,
// and no delivery of it will come: it is never attached to. Its record is concluded with nothing
// delivered, its count kept, as it ran. Where it is this start's own attempt, the start fails for
// now, so the review runs again under a new attempt; an earlier one is passed over.
//
// A run's key is the repository's node id and the request's id (`runKeyOf`), as a queue job's
// begins with that node id: unique in the installation billing counts by.
import { SandboxError } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { askCounted, heldIn, notYet, RequestRefused, statusesOf } from "./ask.ts";
import type { RunnerPort } from "./contract.ts";
import type { RunCounts } from "./queueJob.ts";
import { runKeyOf } from "./request.ts";
import {
  type AnswerAsk,
  answerRequest,
  type Built,
  type Named,
  REVIEW_TAG,
  type ReviewAsk,
  reviewIdOf,
  reviewRequest,
} from "./review.ts";

export interface ReviewStartDeps {
  /** The review's front, built with `REVIEW_TAG`. */
  readonly runner: RunnerPort;
  /** Where each run asked of the runner is counted, and taken back: the queue's own. */
  readonly runs: RunCounts;
  /** The repository's GraphQL node id: what a run's key begins with. */
  readonly repoNodeId: Effect.Effect<string, unknown>;
  /**
   * The review worker's store records attempt `named` as awaited (`requesterId`) before it is
   * sent, or awaited no more (none) where it certainly never began.
   */
  readonly awaited: (named: Named, requesterId: string | undefined) => Effect.Effect<void, unknown>;
  /** Whether the store records attempt `named` as awaited: a start of it was sent before. */
  readonly isAwaited: (named: Named) => Effect.Effect<boolean, unknown>;
  /**
   * The earlier attempts of `named`'s review (or question) the store records as awaited, no
   * delivery having concluded them: oldest first.
   */
  readonly awaiting: (named: Named) => Effect.Effect<ReadonlyArray<Named>, unknown>;
  /**
   * The store forgets earlier attempt `earlier`, its count taken back, under the start of `by`:
   * called only once that take-back succeeded.
   */
  readonly forgotten: (earlier: Named, by: Named) => Effect.Effect<void, unknown>;
  /** Whether `named` is still its review's (or its question's) current claim. */
  readonly holds: (named: Named) => Effect.Effect<boolean, unknown>;
  /** The store concludes attempt `named` with nothing delivered: the runner gave up telling it. */
  readonly concluded: (named: Named) => Effect.Effect<void, unknown>;
}

/** A start under a claim that is over: it asked, counted and sent nothing. */
export class ClaimOver extends Schema.TaggedError<ClaimOver>()("ClaimOver", {
  reason: Schema.String,
}) {}

/**
 * Why a start fails for now: the runner gave up telling its own attempt's run. The worker tries
 * the review again while it has attempts left, as for any failure for now, and else ends it.
 */
export const RUNNER_GAVE_UP =
  "the job runner gave up telling this attempt's run, so its result never came";

/** The runner's state of a run it gave up telling. */
const UNDELIVERABLE = "Undeliverable";

/** Why a start asks nothing yet: an earlier attempt's count cannot be taken back yet. */
export const EARLIER_ATTEMPT_KEPT = "an earlier attempt's count could not be taken back yet";

/** The review requester's starts: a review's attempt, and an answer's. */
export const reviewStarts = (deps: ReviewStartDeps) => {
  if (deps.runner.tag !== REVIEW_TAG) throw new Error("the review's front is built with its tag");
  const start = (build: () => Built, named: Named, place: ReviewAsk["place"], isPrivate: boolean) =>
    Effect.suspend(() => {
      const built = build();
      const own = reviewIdOf(named);
      const jobOf = (requesterId: string) => ({
        installationId: place.installationId,
        repoId: place.repoId,
        requesterId,
      });
      return Effect.gen(function* () {
        // A start under a claim that is over acts on nothing: a later claim's start does.
        if (!(yield* deps.holds(named)))
          return yield* Effect.fail(
            new ClaimOver({ reason: `${own} is no longer its run's claim` }),
          );
        // The runs this start may attach to: its own attempt's, and each earlier one awaited.
        // Earlier is a lower attempt: a later one is a newer claim's, never this start's to settle.
        const asked = yield* deps.isAwaited(named);
        const all = (yield* deps.awaiting(named)).filter((e) => e.attempt < named.attempt);
        const runs = [own, ...all.map(reviewIdOf)].map(jobOf);
        const told = yield* statusesOf(deps.runner, runs, asked || all.length > 0);
        // A run the runner gave up telling is over: its record concluded, never attached to.
        const gaveUp = (i: number) => told[i]?.state === UNDELIVERABLE;
        if (gaveUp(0)) {
          yield* deps.concluded(named);
          return yield* Effect.fail(new SandboxError({ reason: RUNNER_GAVE_UP }));
        }
        for (const [i, e] of all.entries()) if (gaveUp(i + 1)) yield* deps.concluded(e);
        const earlier = all.filter((_, i) => !gaveUp(i + 1));
        if (yield* heldIn(told.filter((_, i) => !gaveUp(i)))) return undefined;
        const repo = yield* deps.repoNodeId;
        // None held: each earlier attempt never reached the runner. Its count goes first, and its
        // record only once it has; one that cannot go yet asks nothing now. A count taken back
        // twice, as two starts may each find it unheld, is taken back once: billing's take-back
        // is by its key.
        for (const e of earlier) {
          const back = yield* Effect.result(
            deps.runs.takenBack(runKeyOf(repo, reviewIdOf(e)), isPrivate, "not held"),
          );
          if (back._tag === "Failure") return yield* Effect.fail(notYet(EARLIER_ATTEMPT_KEPT));
          yield* deps.forgotten(e, named);
        }
        // A request the runner would not take is not made, the earlier attempts settled all the
        // same.
        if (built._tag === "Unbuildable")
          return yield* Effect.fail(new RequestRefused({ reason: built.why }));
        return yield* askCounted(
          deps.runner,
          deps.runs,
          repo,
          isPrivate,
          built.request,
          (requesterId) => deps.awaited(named, requesterId),
        );
      });
    });
  return {
    review: (a: ReviewAsk, isPrivate: boolean) =>
      start(
        () => reviewRequest(a),
        { kind: "review", pr: a.pr, review: a.review, attempt: a.attempt },
        a.place,
        isPrivate,
      ),
    answer: (a: AnswerAsk, isPrivate: boolean) =>
      start(
        () => answerRequest(a),
        { kind: "answer", pr: a.pr, review: a.review, question: a.question, attempt: a.attempt },
        a.place,
        isPrivate,
      ),
  };
};
