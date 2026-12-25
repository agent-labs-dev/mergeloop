// The take of a question put to the agent in a finding's thread, up to its answer's run begun:
// the Rust's `question` (`crates/mergepatrol/src/review.rs`), in a pass whose take of a review
// found none, one question a pass at most. Each ends as one of these:
//
// - nothing to claim; or the question's review claimed under the store's fence (`claim`);
// - answered with why there is none, no run asked and nothing counted, its reply owed: the review
//   no longer its PR's latest, the head moved, the PR merging into another branch or no longer
//   told to merge, the day's questions used up (counted as asking counts them), no key; or the
//   runner refusing it for good, or past the longest a run may stay untold; or a day past its
//   asking, with no run of it under way;
// - answered with why there is none and no reply: its finding no longer takes a question, or
//   GitHub has no such PR;
// - its claim given back, to be taken again: a limit (until it lifts, stopping the pass), a read
//   or a start that failed for now, the runner at capacity, or a run it cannot yet tell; or, a day
//   past its asking, a run of it under way, until that run's bound, nothing started;
// - its run begun; or its claim found over, nothing written.
import { Provider, RepoConfig, type Review, ReviewStatus } from "@mergeloop/core";
import { GitHubNotFound } from "@mergeloop/github";
import { clipUtf8, QUESTION_CAPS, type ReviewStore, takesQuestion } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { QUESTION_LIMITS } from "./Replies.ts";
import {
  LEASE_MS,
  limitOf,
  limitWait,
  NO_KEY,
  NOT_YET_FOR_MS,
  RETRY_AFTER_MS,
  type StartAnswer,
  said,
  type WorkerDeps,
} from "./Worker.ts";

/** Why a question has no answer, as its reply says it after "The agent could not answer". */
export const NOT_LATEST = "A newer review of the PR stands in its review's place.";
export const MOVED_ON = "The PR moved on since the review: its new head gets a review of its own.";
export const OTHER_BRANCH = "The PR merges into another branch than the review was made for.";
export const NOT_TOLD_TO_MERGE = "The PR is no longer told to merge.";
export const NO_LONGER_HOLDS = "Its finding no longer holds.";
export const DAY_USED = "The repository's answers for today are used up.";
export const PR_GONE = "The PR is no longer on GitHub.";
export const EXPIRED = "No answer came within a day of the question.";
/** Why a question past its day is waited on: a run of it, begun before, may still deliver. */
export const WAITING_RUN = "a run of it begun within its day may still deliver";

/** How long a question waits for its answer: past it, with no run of it under way, none comes. */
export const QUESTION_LIFE_MS = 24 * 60 * 60 * 1000;
export const NOT_TOLD_RUN =
  "The job runner could not say whether its run was still going, past the longest a run takes.";

/**
 * What an answer's run is asked from: the review requester's `AnswerAsk`, which the object hands
 * on to its starts (a type the server checks the two against).
 */
export interface QuestionAsk {
  readonly place: WorkerDeps["place"];
  readonly repo: string;
  readonly pr: number;
  readonly review: number;
  readonly attempt: number;
  readonly head: string;
  readonly trunk: string;
  readonly onto: string;
  readonly below: string | null;
  readonly fork: boolean;
  readonly settings: unknown;
  readonly onPlan: boolean;
  readonly question: string;
  readonly finding: Review.Finding;
  readonly text: string;
  readonly sentBack: boolean;
}

export interface QuestionDeps
  extends Pick<WorkerDeps, "place" | "repo" | "pull" | "told" | "headOf" | "credential"> {
  readonly store: Pick<
    ReviewStore["Service"],
    | "claimQuestion"
    | "latestReview"
    | "answerQuestion"
    | "releaseQuestion"
    | "questionsToday"
    | "questionAskedAt"
    | "attemptsAwaiting"
  >;
  /** The answer's run asked of the job runner through the review's requester, as it answered. */
  readonly start: (ask: QuestionAsk, isPrivate: boolean) => Effect.Effect<StartAnswer, unknown>;
}

/** What the take of a question came to. */
export type QuestionTaken =
  | { readonly kind: "none" }
  | {
      /** `errored`: answered with why there is none. `released`: its claim given back. */
      readonly kind: "started" | "errored" | "released" | "lost";
      readonly review: number;
      readonly question: string;
      readonly why?: string;
    }
  | {
      readonly kind: "limited";
      readonly review: number;
      readonly question: string;
      readonly until: Option.Option<number>;
    };

const encodeSettings = Schema.encodeSync(RepoConfig.RepoSettings);

export const questionTake = (deps: QuestionDeps) => {
  const { store } = deps;
  return (now: number): Effect.Effect<QuestionTaken, unknown> =>
    Effect.gen(function* () {
      const claimed = yield* store.claimQuestion(LEASE_MS, now);
      if (Option.isNone(claimed)) return { kind: "none" } as const;
      const [r, q] = claimed.value;
      const named = { review: r.id, question: q.id };
      const lost = { kind: "lost", ...named } as const;
      /** No answer, saying `why` cut to the store's cap: no run asked, its reply owed where `owed`. */
      const errored = (text: string, owed = true) => {
        const why = clipUtf8(text, QUESTION_CAPS.error);
        return Effect.map(
          store.answerQuestion(r.id, r.claim, q.id, { error: why }, now, owed),
          (wrote) => (wrote ? ({ kind: "errored", ...named, why } as const) : lost),
        );
      };
      /** Its claim given back, to be taken again `after` on. */
      const released = (why: string, after = RETRY_AFTER_MS) =>
        Effect.map(store.releaseQuestion(r.id, r.claim, after, now), (wrote) =>
          wrote ? ({ kind: "released", ...named, why } as const) : lost,
        );
      /**
       * A read or a start that failed: GitHub has no such PR, for good, with no PR to reply on; a
       * limit gives the claim back until it lifts, told even where the store cannot keep that.
       */
      const failed = (e: unknown): Effect.Effect<QuestionTaken, unknown> =>
        e instanceof GitHubNotFound && e.pr === r.number
          ? errored(PR_GONE, false)
          : Option.match(limitOf(e), {
              onNone: () => released(said(e)),
              onSome: (limit) =>
                Effect.as(
                  Effect.catch(released(said(e), limitWait(limit.until, now)), (s) =>
                    Effect.logWarning(
                      "a question's pause on a limit could not be kept: the limit still stops the pass",
                    ).pipe(Effect.annotateLogs({ review: r.id, question: q.id, why: said(s) })),
                  ),
                  { kind: "limited", ...named, until: limit.until } as const,
                ),
            });
      // Its runs not concluded, as the store has them now.
      const runs = Effect.map(store.attemptsAwaiting(r.id), (all) =>
        all.filter((w) => w.attempt.kind === "answer" && w.attempt.question === q.id),
      );
      const latest = yield* store.latestReview(r.number);
      if (!Option.exists(latest, (l) => l.id === r.id)) return yield* errored(NOT_LATEST);
      const f = r.findings.find((f) => f.finding.id === q.finding);
      if (f === undefined || !takesQuestion(r, f)) return yield* errored(NO_LONGER_HOLDS, false);
      // A day past its asking, no start is asked for it again: a run of it under way may still
      // deliver until its own bound, and is waited for; with none, no answer comes.
      if (now >= (yield* store.questionAskedAt(r.id, q.id)) + QUESTION_LIFE_MS) {
        const until = boundOf(yield* runs, now);
        return until === undefined
          ? yield* errored(EXPIRED)
          : yield* released(WAITING_RUN, until - now);
      }
      const read = yield* Effect.result(
        Effect.gen(function* () {
          const pull = yield* deps.pull(r.number);
          // A fork's head is its pull ref's, which its GraphQL lags behind: it is not checked.
          if (!pull.fork && pull.head !== r.headSha) return MOVED_ON;
          if (!ReviewStatus.answersFor(r, pull.trunk)) return OTHER_BRANCH;
          const told = yield* deps.told(r.number, pull);
          if (!told.requested) return NOT_TOLD_TO_MERGE;
          if ((yield* store.questionsToday(now, r.id, q.id)) >= QUESTION_LIMITS.perDay)
            return DAY_USED;
          const [provider] = RepoConfig.agentModel(told.settings.agent, "review");
          const credential = yield* deps.credential(provider);
          if (Option.isNone(credential)) return noKey(provider);
          const ask: QuestionAsk = {
            place: deps.place,
            repo: deps.repo,
            pr: r.number,
            review: r.id,
            // Each claim of the review is its own attempt, by its own id.
            attempt: r.claim,
            head: r.headSha,
            trunk: pull.trunk,
            onto: yield* deps.headOf(pull.base),
            below: pull.base === pull.trunk ? null : pull.base,
            fork: pull.fork,
            settings: encodeSettings(told.settings),
            onPlan: credential.value.onPlan,
            question: q.id,
            finding: f.finding,
            text: q.question,
            sentBack: f.sent_back,
          };
          return { ask, private: pull.private };
        }),
      );
      if (read._tag === "Failure") return yield* failed(read.failure);
      if (typeof read.success === "string") return yield* errored(read.success);
      const { ask } = read.success;
      const started = yield* Effect.result(deps.start(ask, read.success.private));
      if (started._tag === "Failure") return yield* failed(started.failure);
      const a = started.success;
      switch (a.kind) {
        case "started":
          return { kind: "started", ...named } as const;
        case "lost":
          return lost;
        case "refused":
          return yield* errored(said(a.why));
        case "at capacity":
        case "for now":
          return yield* released(said(a.why));
        // Bounded as a review's is: a run of it kept, none under way, is past the longest it may take.
        case "not yet": {
          const kept = yield* runs;
          return kept.length > 0 && !underWayAt(kept, now)
            ? yield* errored(NOT_TOLD_RUN)
            : yield* released(said(a.why));
        }
      }
    });
};

/**
 * Whether a run of a question is under way at `now`: one of its runs not concluded, recorded within
 * the longest a run may stay untold (`NOT_YET_FOR_MS`).
 */
export const underWayAt = (
  runs: ReadonlyArray<{ readonly awaitedAt: number }>,
  now: number,
): boolean => boundOf(runs, now) !== undefined;

/** When the last of `runs` under way at `now` reaches its bound: none where none is under way. */
const boundOf = (
  runs: ReadonlyArray<{ readonly awaitedAt: number }>,
  now: number,
): number | undefined => {
  const bounds = runs.map((w) => w.awaitedAt + NOT_YET_FOR_MS).filter((b) => now < b);
  return bounds.length === 0 ? undefined : Math.max(...bounds);
};

/** Why there is no answer without a key for `provider`'s models. */
const noKey = (provider: Provider.Provider) =>
  `${NO_KEY} in the workspace's settings for ${Provider.name(provider)}: the agent cannot answer.`;
