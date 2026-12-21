// Has GitHub send the webhook deliveries that failed again, as when MergeLoop was down: the queue
// reads only what webhooks say changed, so a lost one leaves a read stale until the queue reads
// the whole repo again. `redeliver_once` in `crates/mergepatrol/src/redeliver.rs`, run by a cron
// instead of a loop, with its record in `Redeliveries` instead of memory.
//
// A run, in order: the secret (none: webhooks are off, nothing done); the last delivery seen;
// one listing, newest first, down to the last seen or `SWEEP_PAGES` pages; every part of it
// recorded (`record`, which decides nothing and moves no cursor); then, once, `settle`: rows at
// their tries given up, rows untouched three days pruned, the last seen moved to the newest, the
// pending selected; then up to `REDELIVER_LIMIT` redeliveries, never tried first, then by their
// last try. It keeps no place between runs: each lists from the top.
//
// A run that dies between two steps: before `settle`, the cursor has not moved, so the next run
// lists the same again, and recording it twice is harmless; after it, the pending not yet asked
// for stay pending; a redelivery asked for but not recorded is asked again.
//
// A run that reaches its page cap before the last seen says so (`capped`, and a warning with how
// far down it got), and the last seen moves to the newest all the same: the deliveries between
// are never looked at. The Rust has the same gap at 10 pages, silently. Accepted because the
// sweep only hastens what the queue's own full reads bring anyway: a delivery it misses costs
// time, not state. Holding a place instead needed GitHub to keep serving an old cursor; it need
// not.
//
// Differs from the Rust on purpose: the pending rotate. A redelivery GitHub refuses counts no try,
// as in the Rust, but goes to the back, so the same refusals are not asked first every run. A 404
// counts a try: GitHub may say it for a moment, and with rotation three tries starve nothing.
//
// Bounded, the arithmetic: `RUN_BUDGET` is 100 requests to GitHub, every retry and redirect hop
// counted. `SWEEP_PAGES` 50 listing requests, `REDELIVER_LIMIT` 40 redeliveries, and 10 to spare
// for a retry or a redirect; past the budget the run stops where it is. D1: the secret, the last
// seen, a record per 1,000 deliveries listed (5 at most), one settle, one call a redelivery: 48. In
// memory, at most 5,000 listed deliveries, about 1 MB. About 150 subrequests of Workers Paid's 10,000.
import {
  delivered,
  type GitHubError,
  GitHubNotFound,
  GitHubRateLimited,
  Hooks,
  isBudgetExceeded,
  RequestCount,
} from "@mergeloop/github";
import { MAX_DELIVERIES, Redeliveries } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { WebhookSecret } from "./WebhookSecret.ts";

const option = <A>(a: A | undefined): Option.Option<A> =>
  a === undefined ? Option.none() : Option.some(a);

/** The most redeliveries one run asks for: the rest stay pending for the next. */
export const REDELIVER_LIMIT = 40;

/** The most pages of deliveries one run lists, 100 each. */
export const SWEEP_PAGES = 50;

/** The most requests to GitHub one run sends, every retry and redirect hop counted. */
export const RUN_BUDGET = 100;

/** GitHub keeps a delivery three days: a pending one untouched that long is gone. */
export const KEEP_MS = 3 * 24 * 60 * 60 * 1000;

/** The most pending rows one run prunes. */
export const PRUNE_LIMIT = 1000;

/** How a run ended. */
export interface Swept {
  /** No webhook secret: webhooks are off, and nothing was done. */
  readonly off: boolean;
  /** Deliveries the listing read. */
  readonly listed: number;
  /**
   * The listing reached `SWEEP_PAGES` before the last seen: deliveries older than its oldest
   * and newer than the last seen are never looked at.
   */
  readonly capped: boolean;
  /** Redeliveries GitHub took. */
  readonly redelivered: number;
  /** Redeliveries GitHub refused, or that failed: still pending, no try counted, to the back. */
  readonly refused: number;
  /** Redeliveries of deliveries GitHub said it no longer has: a try each. */
  readonly gone: number;
  /** Given up on in this run, after their tries. */
  readonly gaveUp: ReadonlyArray<string>;
  /** More were pending than this run asked for. */
  readonly more: boolean;
  /** The run stopped at a rate limit, which lifts then. */
  readonly rateLimitedUntil: Option.Option<DateTime.Utc>;
  /** The run stopped at its request budget. */
  readonly budgetSpent: boolean;
  readonly pruned: number;
}

/** A run failed before it took anything in: the next starts at the same place. */
export class SweepFailed extends Schema.TaggedError<SweepFailed>()("SweepFailed", {
  reason: Schema.String,
}) {}

const OFF: Swept = {
  off: true,
  listed: 0,
  capped: false,
  redelivered: 0,
  refused: 0,
  gone: 0,
  gaveUp: [],
  more: false,
  rateLimitedUntil: Option.none(),
  budgetSpent: false,
  pruned: 0,
};

const reasonOf = (e: GitHubError): string => {
  switch (e._tag) {
    case "GitHubNotFound":
      return `not found: ${e.what}`;
    case "GitHubFailed":
      return e.reason;
    case "GitHubRateLimited":
      return "rate limited";
  }
};

/** One run, within `budget` requests to GitHub. `now` is read once, here. */
export const sweepWith = (options: {
  readonly budget: number;
}): Effect.Effect<Swept, SweepFailed, Hooks | Redeliveries | WebhookSecret> =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const secret = yield* WebhookSecret.use((s) => s.get).pipe(
      Effect.mapError((e) => new SweepFailed({ reason: e.reason })),
    );
    if (Option.isNone(secret)) return OFF;
    const hooks = yield* Hooks;
    const store = yield* Redeliveries;
    const storeFailed = (e: { readonly message: string }) => new SweepFailed({ reason: e.message });

    const last = yield* Effect.mapError(store.last, storeFailed);
    const listing = yield* Effect.result(hooks.deliveries(last, SWEEP_PAGES));
    if (Result.isFailure(listing)) {
      const e = listing.failure;
      if (e instanceof GitHubRateLimited) {
        return { ...OFF, off: false, rateLimitedUntil: Option.some(e.until) };
      }
      if (isBudgetExceeded(e)) return { ...OFF, off: false, budgetSpent: true };
      return yield* new SweepFailed({ reason: reasonOf(e) });
    }
    const { deliveries, reached } = listing.success;
    if (!reached) {
      yield* Effect.logWarning("the redelivery listing stopped at its page cap").pipe(
        Effect.annotateLogs({
          pages: SWEEP_PAGES,
          oldestListed: deliveries.at(-1)?.id,
          lastSeen: Option.getOrUndefined(last),
        }),
      );
    }
    // One operation, in two steps: every part recorded, then decided on once, whole.
    for (let end = deliveries.length; end > 0; end -= MAX_DELIVERIES) {
      const part = deliveries.slice(Math.max(0, end - MAX_DELIVERIES), end);
      yield* Effect.mapError(
        store.record(
          part.map((d) => ({ id: d.id, guid: d.guid, delivered: delivered(d) })),
          now,
        ),
        storeFailed,
      );
    }
    const pending = yield* Effect.mapError(
      store.settle(option(deliveries[0]?.id), now, REDELIVER_LIMIT, {
        before: Math.max(0, now - KEEP_MS),
        limit: PRUNE_LIMIT,
      }),
      storeFailed,
    );
    for (const guid of pending.gaveUp) {
      yield* Effect.logWarning("a webhook delivery keeps failing, giving up").pipe(
        Effect.annotateLogs({ guid }),
      );
    }

    let redelivered = 0;
    let refused = 0;
    let gone = 0;
    let rateLimitedUntil = Option.none<DateTime.Utc>();
    let budgetSpent = false;
    for (const { guid, id } of pending.redeliver) {
      yield* Effect.logInfo("redelivering a failed webhook").pipe(
        Effect.annotateLogs({ delivery: id }),
      );
      const sent = yield* Effect.result(hooks.redeliver(id));
      if (Result.isSuccess(sent)) {
        redelivered++;
        yield* Effect.mapError(store.sent(guid, id, now), storeFailed);
        continue;
      }
      const e = sent.failure;
      if (e instanceof GitHubRateLimited) {
        rateLimitedUntil = Option.some(e.until);
        break;
      }
      if (isBudgetExceeded(e)) {
        budgetSpent = true;
        break;
      }
      yield* Effect.logWarning("could not redeliver a webhook").pipe(
        Effect.annotateLogs({ delivery: id, error: reasonOf(e) }),
      );
      if (e instanceof GitHubNotFound) {
        // GitHub no longer has it, or says so for a moment: a try, toward giving up.
        gone++;
        yield* Effect.mapError(store.sent(guid, id, now), storeFailed);
      } else {
        // Refused otherwise: no try, as in the Rust, but to the back.
        refused++;
        yield* Effect.mapError(store.refused(guid, id, now), storeFailed);
      }
    }

    return {
      off: false,
      listed: deliveries.length,
      capped: !reached,
      redelivered,
      refused,
      gone,
      gaveUp: pending.gaveUp,
      // Stopped with pending left: a rate limit or the budget cut the run short.
      // A run cut short by a rate limit or its budget leaves the one it stopped at pending.
      more: pending.more || Option.isSome(rateLimitedUntil) || budgetSpent,
      rateLimitedUntil,
      budgetSpent,
      pruned: pending.pruned,
    };
  }).pipe(
    Effect.provideServiceEffect(
      RequestCount,
      Effect.sync(() => ({ count: 0, limit: options.budget })),
    ),
  );

/** One run, within `RUN_BUDGET`: what the cron calls. */
export const sweep = sweepWith({ budget: RUN_BUDGET });
