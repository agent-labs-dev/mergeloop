// The review's live wake for one repository, as an alarm runs it after the queue's steps
// (`ReviewWake`): the repository read live, the App's clients and the run's start for it, the
// review's inputs (`reviewInputs`), and `wake` over its pass (`reviewRun`), answered as the alarm
// takes it (`wakeAnswerOf`). Built afresh by every wake: nothing of one alarm's is kept for the
// next. The alarm is given it where the deployment runs reviews (`MERGELOOP_REVIEW`,
// `RepoQueue.ts`).
//
// Its requests to GitHub are counted on a counter of its own (`REVIEW_REQUESTS_PER_ALARM`), set
// for each wake, whatever counter the fiber that runs it carries: the queue's requests never count
// against it, nor its against the queue's (`GITHUB_REQUESTS_PER_ALARM`). Spent, its pass stops
// where it is and goes on at the next wake from the steps already taken; nothing tells the queue
// of a rate limit. What it holds a day is ended or given up, saying MergeLoop's own budget held it.
import { RequestCount } from "@mergeloop/github";
import { type RunOf, reviewRun, wake } from "@mergeloop/review";
import type { Heard, RepoStore, ReviewStore } from "@mergeloop/store";
import { isOn, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { appClients, Held } from "./QueueEnv.ts";
import { type ReviewWakeAnswer, wakeAnswerOf } from "./ReviewAlarm.ts";
import { reviewInputs } from "./ReviewInputs.ts";

/**
 * At most the HTTP requests to GitHub one review wake sends, apart from the queue's. A pass at its
 * heaviest: an end concluded (the PR, its config, its code owners at three places, the PR again,
 * about 8), a post with about twenty thread steps (its reads, the review, a reply or a resolve
 * each, the dismissal's listing and writes, the reviewers asked: about 60), a run started (the PR,
 * its config, its threads, the base's head: about 6), and a token minted: about 80. A wake runs
 * at most `PASSES_PER_WAKE` (5) passes: 400.
 *
 * Each wake has the whole of it, never what another left: its counter is made for the wake, and
 * its passes share it. The heaviest single step is a post on a PR at the paging caps (5,000
 * threads, 5,000 reviews): its reads about 100 requests, the whole post about 200 with its threads
 * read again and its reviews listed for the dismissal. A wake that stops mid-post goes on at the
 * next from the steps already taken.
 *
 * The alarm's ceiling, in one place: the platform's subrequests per invocation, 10,000 on the paid
 * plan, as `Hosted.ts`' note on the platform reads it. An alarm sends GitHub at most the queue's
 * `GITHUB_REQUESTS_PER_ALARM` (900) and this (400): 1,300. The stores' and the runners' calls come
 * on top where the platform counts them: a few per step, far from the rest.
 */
export const REVIEW_REQUESTS_PER_ALARM = 400;

type Clients = Effect.Success<ReturnType<typeof appClients>>;

/** What the object hands the live wake: each read for the alarm it runs in, needing `R`. */
export interface LiveWakeOf<R = never> {
  readonly publicUrl: string;
  /** The App's clients for the installation, as the alarm built them. */
  readonly clientsFor: (installationId: number) => Effect.Effect<Clients, unknown, R>;
  /**
   * The runs' starts for `held`, over `clients`: the runners' port's `review.startFor` and
   * `review.answerFor`.
   */
  readonly startsFor: (
    held: Held,
    clients: Clients,
  ) => Effect.Effect<Pick<RunOf, "start" | "answer">, unknown, R>;
  readonly store: ReviewStore["Service"];
  readonly repoStore: RepoStore["Service"];
  readonly heard: Heard["Service"];
  /** Its requests' ceiling: `REVIEW_REQUESTS_PER_ALARM`. */
  readonly requests: number;
}

const NOTHING: ReviewWakeAnswer = { next: Option.none(), limitedUntil: Option.none() };

/**
 * The review's wake for repository `repoId`: none where no workspace has it, or its queue is off
 * or its installation suspended since the alarm's own check (`isOn`).
 */
export const liveReviewWake =
  <R = never>(o: LiveWakeOf<R>) =>
  (repoId: number) =>
    Effect.gen(function* () {
      const row = yield* (yield* Workspaces).liveRepo(repoId);
      if (Option.isNone(row) || !isOn(row.value)) return NOTHING;
      const held = { repo: row.value.repo, repoId, installationId: row.value.installationId };
      const counter = { count: 0, limit: o.requests };
      return yield* Effect.gen(function* () {
        const clients = yield* o.clientsFor(held.installationId);
        const inputs = yield* reviewInputs({
          held,
          publicUrl: o.publicUrl,
          clients,
          starts: yield* o.startsFor(held, clients),
          store: o.store,
          repoStore: o.repoStore,
          heard: o.heard,
        });
        return wakeAnswerOf(yield* wake(reviewRun(inputs), o.store));
      }).pipe(Effect.provideService(RequestCount, counter));
    });
