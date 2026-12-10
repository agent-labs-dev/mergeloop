// How the agent's review did: `review_stats_view` of `crates/web/src/review_stats.rs`, over the
// PRs first reviewed in the window, in the repos the user can read. The Rust reads every review
// of those PRs and counts in Rust; `History.reviewStats` counts in SQL, the same way.
import { ReviewStatsHandlers } from "@mergeloop/api/handlers";
import type { ReviewStatsViews } from "@mergeloop/api/routes";
import { History, type ReviewStats } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { internal } from "./common.ts";
import { onOneClock } from "./OneClock.ts";
import { asU32, named, queryDays, queryRepo, sliceOf, workspaceRepos } from "./queue.ts";

const storeFailed = internal("the store");

/** `ReviewStatsView`. */
export const reviewStatsView = (s: ReviewStats): ReviewStatsViews.ReviewStatsView => ({
  days: s.days,
  prs: asU32(s.prs),
  changes: {
    fixed: asU32(s.changes.fixed),
    wrong: asU32(s.changes.wrong),
    intended: asU32(s.changes.intended),
    dismissed: asU32(s.changes.dismissed),
    open: asU32(s.changes.open),
  },
  rounds: {
    passed: asU32(s.rounds.passed),
    first_review: asU32(s.rounds.firstReview),
    one_round: asU32(s.rounds.oneRound),
    five_plus: asU32(s.rounds.fivePlus),
    mean_reviews: Option.getOrNull(s.rounds.meanReviews),
    not_passed: asU32(s.rounds.notPassed),
  },
  humans: {
    asked_prs: asU32(s.humans.askedPrs),
    answered: asU32(s.humans.answered),
    wait_p50_secs: Option.getOrNull(s.humans.waitP50Secs),
  },
});

export const make = (h: Context.Service.Shape<typeof History>) =>
  onOneClock(
    ReviewStatsHandlers.of({
      reviewStats: ({ params, query }) =>
        Effect.gen(function* () {
          const [id, readable] = yield* workspaceRepos(params.id);
          const repo = yield* queryRepo(query);
          const days = yield* queryDays(query);
          // The author is no review's: the Rust's reads every author's.
          const slice = sliceOf(yield* named(h, id, readable, repo), Option.none());
          const stats = yield* h
            .reviewStats(id, slice, days, yield* Clock.currentTimeMillis)
            .pipe(Effect.mapError(storeFailed));
          return reviewStatsView(stats);
        }),
    }),
  );

export const ReviewStatsLive: Layer.Layer<ReviewStatsHandlers, never, History> = Layer.effect(
  ReviewStatsHandlers,
  Effect.map(History, make),
);
