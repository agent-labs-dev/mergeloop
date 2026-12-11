// The review gate as the queue's `ReviewGate`, over the repo's `ReviewStore`: the Rust's
// `review_hold` and `pass_review`, from one answer.
//
// - With the review off, nothing holds, and nothing is written on GitHub.
// - On, with no sandbox to run it in: the refusal a deployment gives today (`NotPorted`,
//   `review`): the unit leaves once, told why.
// - On, with one: `reviewHold`. Where it ran and nothing holds, `passReview` shows it on GitHub
//   for the PRs as the step read them, from the same answer: nothing read in between decides it.
//   GitHub shows only what the store holds: at once where the rows were already committed, else
//   once the step has committed them. Once a step.
// - What it writes goes to the step; it calls GitHub as the step does, each call counted. The
//   reviews or settings it cannot read wait (`ReviewUnavailable`); GitHub's rate limit is the
//   loop's. Never a refusal, never a defect.
import type { RepoName, ReviewSettings } from "@mergeloop/core";
import { NotPorted, ReviewGate, ReviewUnavailable } from "@mergeloop/queue";
import { ReviewStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { reviewHold } from "./Gate.ts";
import { passReview } from "./Pass.ts";

export interface GateOptions {
  readonly repo: RepoName;
  /** Whether the deployment has a sandbox to run a review's job in. */
  readonly sandbox: boolean;
  /** The review settings `read_repo` makes of the workspace's and the repo's `settings`. */
  readonly settingsOf: (
    settings: Parameters<ReviewGate["Service"]["hold"]>[0],
  ) => Effect.Effect<ReviewSettings.ReviewSettings, ReviewUnavailable>;
  readonly now: Effect.Effect<number>;
}

/** The gate over the repo's reviews, taken now. */
export const reviewGate = (
  o: GateOptions,
): Effect.Effect<ReviewGate["Service"], never, ReviewStore> =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    return ReviewGate.of({
      hold: (settings, stacked, heads, trunk, step, layers) =>
        Effect.gen(function* () {
          const review = yield* o.settingsOf(settings);
          if (!review.enabled) return Option.none();
          if (!o.sandbox) {
            return yield* new NotPorted({
              feature: "review",
              where: "this deployment does not run the agent's review",
            });
          }
          const decided = yield* reviewHold({
            repo: o.repo,
            trunk,
            review,
            stacked,
            heads,
            now: yield* o.now,
            step,
          }).pipe(
            Effect.provideService(ReviewStore, store),
            Effect.catchTag("StoreError", (e) =>
              Effect.fail(new ReviewUnavailable({ reason: e.message })),
            ),
          );
          // A review it started waits for the review worker, which nothing runs yet.
          if (Option.isNone(decided.hold)) {
            // Once a step: GitHub shows what the store holds, at once where it holds it already,
            // else once the step has committed it.
            const key = `pass:${heads.map(([n, h]) => `${n}@${h}`).join()}`;
            const pass = passReview(o.repo, layers, heads);
            const prs = heads.map(([n]) => n);
            // Rows of the step's yet to commit: GitHub is shown them once they have, by the
            // decisions that stand then, the pass filed again under its key by each ask.
            if (step.rowsPending()) step.afterCommit(prs, key, pass);
            else if (!step.decided.has(key)) {
              step.decided.set(key, true);
              yield* pass;
            }
          }
          return decided.hold;
        }),
    });
  });
