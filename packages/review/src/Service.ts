// The review gate as the queue's `ReviewGate`, over the repo's `ReviewStore`: the Rust's
// `review_hold` and `pass_review`, from one answer.
//
// - With the review off, nothing holds, and nothing is written on GitHub: of an earlier ask of
//   the same step either, whose decision the review off replaces.
// - On, with no sandbox to run it in: the refusal a deployment gives today (`NotPorted`,
//   `review`): the unit leaves once, told why.
// - On, with one: `reviewHold`. Where it ran and nothing holds, `passReview` shows it on GitHub
//   for the PRs as the step read them, from the same answer: nothing read in between decides it.
//   GitHub is shown it only once the step has committed (by the step itself, before a merge's
//   last read, where the unit's rows were committed already), and only as the gate's last word
//   on those PRs in the step: nothing of a PR the step refused or ended.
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

/**
 * The units each step asked the gate of, by PR. A step asks the gate of a unit's PRs together; one
 * whose stack lost a layer within the step would leave that layer's decision filed with nothing
 * later to replace it, so it is refused as a defect, loudly. The loop never asks so: a merge reads
 * its stack's layers before it asks.
 */
const unitsOfStep = new WeakMap<object, Map<number, ReadonlyArray<number>>>();

const sameUnit = (step: object, prs: ReadonlyArray<number>): Effect.Effect<void> =>
  Effect.suspend(() => {
    const units = unitsOfStep.get(step) ?? new Map<number, ReadonlyArray<number>>();
    unitsOfStep.set(step, units);
    for (const n of prs) {
      const before = units.get(n);
      if (before?.some((m) => !prs.includes(m))) {
        return Effect.die(
          new Error(
            `the gate was asked of #${n} in [${prs.join(", ")}] after [${before?.join(", ")}] in one step`,
          ),
        );
      }
    }
    for (const n of prs) units.set(n, prs);
    return Effect.void;
  });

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
          if (review.enabled && !o.sandbox) {
            // The refusal is the gate's last word on these PRs too: nothing an earlier ask of the
            // step filed of them stands.
            for (const [n] of heads) step.decide(n, `review:${n}:not-run`);
            step.afterCommit(
              heads.map(([n]) => n),
              Effect.void,
            );
            return yield* new NotPorted({
              feature: "review",
              where: "this deployment does not run the agent's review",
            });
          }
          yield* sameUnit(
            step,
            heads.map(([n]) => n),
          );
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
          // What GitHub is shown of the unit is the gate's last word on its PRs, filed with the step
          // and shown once it has committed (or by the step, before a merge's last read, where its
          // rows are committed already): a pass where the review ran and nothing holds it, else
          // nothing (the review off included), in place of whatever an earlier ask of the step
          // filed. A review it started waits for the review worker, which nothing runs yet.
          const prs = heads.map(([n]) => n);
          step.afterCommit(
            prs,
            review.enabled && Option.isNone(decided.hold)
              ? passReview(o.repo, layers, heads)
              : Effect.void,
          );
          return decided.hold;
        }),
    });
  });
