// The review worker's take of a review, as the Rust's `crates/mergepatrol/src/review.rs` takes
// one (`next`, `review`, `retry_after_error`), up to where its run would begin: the claim, the PR
// read again (`preflight`), and the PR's own refusals. Each ends as the Rust's does:
//
// - nothing to claim; or the review, claimed under the store's fence (`claim`), which a later
//   claim of the same review ends;
// - the PR pushed to (its head no longer the review's) or no longer told to merge: stale;
// - a read outside the PR that failed: tried again `RETRY_AFTER_MS` on while it has attempts
//   left (`retries`), else ended failed, said on the PR's activity as the Rust says it;
// - a fork's PR, or one of more files than the agent reviews: refused, for the conclusion to end
//   (`Unreviewed`), never tried again;
// - else ready to run, with what its run goes on from.
//
// Every write is the store's, fenced by the claim: one made after its review was claimed again,
// or ended, writes nothing. Nothing here runs a review yet: the worker is woken in a later step.
import type { PrNumber, RepoConfig, ReviewSettings } from "@mergeloop/core";
import { describeGitHub, isGitHubError } from "@mergeloop/github";
import type { ReviewDone, ReviewRecord, ReviewStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { ended, refused } from "./Decide.ts";

/** How many runs may fail on errors outside the PR before a human reviews it instead. */
export const ATTEMPTS = 3;
/** How long a review that failed outside the PR waits before it is tried again. */
export const RETRY_AFTER_MS = 60_000;
/** How long a worker holds a review it claimed before another may claim it: the Rust's `STALE`. */
export const LEASE_MS = 45 * 60_000;
/** What a review without a key for its model fails with: never tried again. */
export const NO_KEY = "No model API key";
/** What a review that could not start says, once its attempts are spent. */
export const NOT_STARTED = "The automatic review could not start after the retry limit.";

/** Whether a review failing with `why` outside the PR is tried again, on its `attempts`. */
export const retries = (attempts: number, why: string): boolean =>
  attempts + 1 < ATTEMPTS && !why.startsWith(NO_KEY);

/** The PR as GitHub has it now. */
export interface PullNow {
  readonly head: string;
  readonly fork: boolean;
  /** Every file the PR changes. */
  readonly changedFiles: number;
}

/**
 * Whether the PR is told to merge under the repo's settings and, where it is, those settings and
 * the review's bars: read after, as the Rust reads them, so a PR no longer told to merge goes
 * stale without them.
 */
export type Told =
  | { readonly requested: false }
  | {
      readonly requested: true;
      readonly settings: RepoConfig.RepoSettings;
      readonly bars: ReviewSettings.ReviewSettings;
    };

export interface WorkerDeps {
  readonly store: Pick<ReviewStore["Service"], "claimReview" | "staleReview" | "retryReview">;
  readonly pull: (pr: PrNumber) => Effect.Effect<PullNow, unknown>;
  /** In the Rust's order: the repo's settings, whether the PR is told to merge, the bars. */
  readonly told: (pr: PrNumber, now: PullNow) => Effect.Effect<Told, unknown>;
  /** The files changed between two commits. */
  readonly filesChanged: (base: string, head: string) => Effect.Effect<number, unknown>;
  /**
   * Ends review `r` failed with `done` and records `line`, how it ended, on the PR's activity
   * where its lane holds it, in one commit (`finishReviewSaying`): whether it ended it.
   */
  readonly failed: (
    r: ReviewRecord,
    done: ReviewDone,
    line: readonly [string, string],
    now: number,
  ) => Effect.Effect<boolean, unknown>;
}

/** Why the agent does not review, for the conclusion to end the review with. */
export interface Unreviewed {
  readonly why: string;
  readonly refused: boolean;
}

/** What the take of a review came to. */
export type Taken =
  | { readonly kind: "none" }
  | { readonly kind: "stale" | "retried" | "failed"; readonly review: ReviewRecord }
  | {
      readonly kind: "unreviewed";
      readonly review: ReviewRecord;
      readonly unreviewed: Unreviewed;
    }
  | {
      readonly kind: "ready";
      readonly review: ReviewRecord;
      readonly pull: PullNow;
      readonly told: Extract<Told, { readonly requested: true }>;
      readonly files: number;
    };

/** The most of a failure's text a review keeps: a store's row holds it whole. */
export const SAID_MAX = 4_000;

/**
 * A failure as a review keeps it: a call of GitHub's by its tag, as the queue's loop says one;
 * any other by its message, or as it reads where it has none; cut to `SAID_MAX`.
 */
export const said = (e: unknown): string => {
  const text = isGitHubError(e)
    ? describeGitHub(e)
    : e instanceof Error && e.message !== ""
      ? e.message
      : String(e);
  return text.length > SAID_MAX ? `${text.slice(0, SAID_MAX)}…` : text;
};

export const worker = (deps: WorkerDeps) => {
  const { store } = deps;
  /**
   * A review that failed with `why` outside the PR: tried again later while it has attempts
   * left, else ended failed, its end said on the PR's activity in the same commit.
   */
  const afterError = (r: ReviewRecord, why: string, now: number) =>
    Effect.gen(function* () {
      if (retries(r.attempts, why)) {
        yield* store.retryReview(r.id, r.claim, why, RETRY_AFTER_MS, now);
        return { kind: "retried", review: r } as const;
      }
      const done: ReviewDone = {
        refused: false,
        ranOut: Option.none(),
        status: "failed",
        error: Option.some(why),
        summary: NOT_STARTED,
        findings: [],
        asked: [],
      };
      yield* deps.failed(r, done, ended(done, done.status), now);
      return { kind: "failed", review: r } as const;
    });

  /** A step outside the PR, its failure taken as `afterError` takes it. */
  const outside = <A>(r: ReviewRecord, now: number, step: Effect.Effect<A, unknown>) =>
    Effect.matchEffect(step, {
      onFailure: (e) => Effect.map(afterError(r, said(e), now), (t) => ({ ok: false, t }) as const),
      onSuccess: (a) => Effect.succeed({ ok: true, a } as const),
    });

  /** Claims the next review due at `now`, and takes it as far as its run. */
  const take = (now: number): Effect.Effect<Taken, unknown> =>
    Effect.gen(function* () {
      const claimed = yield* store.claimReview(LEASE_MS, now);
      if (Option.isNone(claimed)) return { kind: "none" } as const;
      const r = claimed.value;
      const stale = () =>
        Effect.as(store.staleReview(r.id, r.claim, now), { kind: "stale", review: r } as const);
      const pulled = yield* outside(r, now, deps.pull(r.number));
      if (!pulled.ok) return pulled.t;
      const pull = pulled.a;
      // A fork's head is its pull ref's, which its GraphQL lags behind: it is not checked.
      if (!pull.fork && pull.head !== r.headSha) return yield* stale();
      const read = yield* outside(r, now, deps.told(r.number, pull));
      if (!read.ok) return read.t;
      // No longer told to merge: dropped, nothing run, nothing posted.
      const told = read.a;
      if (!told.requested) return yield* stale();
      // The files its agent reads: those since an approved head, else all the PR's.
      const counted = yield* Effect.result(
        Option.match(r.sinceHead, {
          onNone: () => Effect.succeed(pull.changedFiles),
          onSome: (since) => deps.filesChanged(since, pull.head),
        }),
      );
      const refusal = counted._tag === "Success" ? refused(pull.fork, counted.success) : undefined;
      if (refusal !== undefined && Option.isSome(refusal))
        return {
          kind: "unreviewed",
          review: r,
          unreviewed: { why: refusal.value, refused: true },
        } as const;
      if (counted._tag === "Failure") {
        const why = said(counted.failure);
        // Out of attempts: the conclusion ends it with the error, as the Rust's does.
        if (!retries(r.attempts, why))
          return { kind: "unreviewed", review: r, unreviewed: { why, refused: false } } as const;
        yield* store.retryReview(r.id, r.claim, why, RETRY_AFTER_MS, now);
        return { kind: "retried", review: r } as const;
      }
      return { kind: "ready", review: r, pull, told, files: counted.success } as const;
    });

  return { take };
};
