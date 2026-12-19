// The review requester's start of a run: a review's attempt, or an answer's to one of its
// questions, by the rules the queue's own runs keep. First the runner is asked whether it holds
// the attempt (`heldOf`, as a one-PR job's start asks): held, the start attaches to it, counting
// and sending nothing; still being taken, not yet; and where the runner cannot say while the
// attempt is already awaited (a start sent before, its answer maybe lost), not yet, its count and
// its record kept. Only where it holds none is it asked (`askCounted`): counted first, by the run's
// key; then recorded as awaited by the review worker's store (`awaited`), as a job can be told
// before its start returns; then sent. A start that certainly never began (the runner refused it,
// for now or for good, or could not be found) has its count taken back and its attempt awaited no
// more. A request the runner would not take (`Built`) is not made: nothing is counted, recorded
// or sent.
//
// A run's key is the repository's node id and the request's id (`runKeyOf`), as a queue job's
// begins with that node id: unique in the installation billing counts by.
import * as Effect from "effect/Effect";
import { askCounted, heldOf, RequestRefused } from "./ask.ts";
import type { RunnerPort } from "./contract.ts";
import type { RunCounts } from "./queueJob.ts";
import {
  type AnswerAsk,
  answerRequest,
  type Built,
  type Named,
  REVIEW_TAG,
  type ReviewAsk,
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
}

/** The review requester's starts: a review's attempt, and an answer's. */
export const reviewStarts = (deps: ReviewStartDeps) => {
  if (deps.runner.tag !== REVIEW_TAG) throw new Error("the review's front is built with its tag");
  const start = (build: () => Built, named: Named, isPrivate: boolean) =>
    Effect.suspend(() => {
      const built = build();
      if (built._tag === "Unbuildable")
        return Effect.fail(new RequestRefused({ reason: built.why }));
      const { request } = built;
      const job = {
        installationId: request.installationId,
        repoId: request.repoId,
        requesterId: request.requesterId,
      };
      return Effect.gen(function* () {
        // The runs this start may attach to: its own attempt's.
        const asked = yield* deps.isAwaited(named);
        if (yield* heldOf(deps.runner, [job], asked)) return undefined;
        const repo = yield* deps.repoNodeId;
        return yield* askCounted(deps.runner, deps.runs, repo, isPrivate, request, (requesterId) =>
          deps.awaited(named, requesterId),
        );
      });
    });
  return {
    review: (a: ReviewAsk, isPrivate: boolean) =>
      start(
        () => reviewRequest(a),
        { kind: "review", pr: a.pr, review: a.review, attempt: a.attempt },
        isPrivate,
      ),
    answer: (a: AnswerAsk, isPrivate: boolean) =>
      start(
        () => answerRequest(a),
        { kind: "answer", pr: a.pr, review: a.review, question: a.question, attempt: a.attempt },
        isPrivate,
      ),
  };
};
