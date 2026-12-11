// What the repo's meta keeps for the scheduler, and the rate limit, which every part honours.
import { RepoStore, type StoreError } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

export const META = {
  /** Steps committed: what effect keys count from. */
  steps: "steps",
  /** Ticks run, for the driver; and when the last began or failed, for `TICK_GAP`. */
  ticks: "ticks",
  /** Ticks that had every trunk's turn. */
  ticksDone: "ticks_done",
  tickAt: "tick_at",
  /** Until when GitHub's rate limit is used up. */
  rateLimitUntil: "rate_limit_until",
  /** Where this pass over the failed PRs is: the last one read. 0 to start a pass. */
  requeueAfter: "requeue_after",
  /** Runs started: what a run's id counts from. */
  runs: "runs",
  /** The trigger label, as the last read of the repo's config named it: the one a pin may be of. */
  trigger: "trigger",
  /** Results stored, each advancing it: the step reading them takes its wakeup only if none came since. */
  results: "results_generation",
  /** The merges of stacks some layers of which are not yet confirmed merged or not: JSON. */
  settling: "merges_settling",
  /** A merge that waited for the review's rows, at the head it waited at: it waits so once. */
  mergeWaited: "merge_waited",
} as const;

/**
 * Until when a `labeled` delivery of `label` is refused, its name renamed or deleted since: the
 * `label` webhook's time, and `LABEL_QUIET` on. GitHub's names are the same in any case.
 */
export const labelChangedKey = (label: string): string => `label_changed:${label.toLowerCase()}`;

export const metaNumber = (key: string): Effect.Effect<number, StoreError, RepoStore> =>
  Effect.map(
    Effect.flatMap(RepoStore, (s) => s.meta(key)),
    (v) => Number(Option.getOrElse(v, () => "0")),
  );

/** GitHub's rate limit is used up until `until`: kept as the latest such time heard of. */
export const limitUntil = (until: number): Effect.Effect<void, StoreError, RepoStore> =>
  Effect.gen(function* () {
    const store = yield* RepoStore;
    const known = yield* metaNumber(META.rateLimitUntil);
    if (until > known) yield* store.setMeta(META.rateLimitUntil, String(until));
  });
