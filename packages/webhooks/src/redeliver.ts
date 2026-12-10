// Has GitHub send the webhook deliveries that failed again, as when MergeLoop was down: the queue
// reads only what webhooks say changed, so a lost one leaves a read stale until the queue reads
// the whole repo again. `redeliver_once` in `crates/mergepatrol/src/redeliver.rs`, run by a cron
// instead of a loop, with its record in `Redeliveries` instead of memory.
//
// Bounded: at most `RUN_BUDGET` requests to GitHub a run, `MAX_DELIVERY_PAGES` pages listed with
// a guard on a repeated cursor, `REDELIVER_LIMIT` redeliveries asked for. A rate limit ends the
// run where it is: a listing not taken in leaves the place where it was, and a redelivery not
// asked for stays pending, so the next run goes on.
//
// Differs from the Rust on purpose, in two ways, each with its test:
// - It keeps its place. More deliveries since the last seen than one run lists: the Rust jumped
//   to the newest and never saw those older than its last page. Here the run keeps where it
//   stopped, and the next goes on from there until it meets the last seen.
// - The pending rotate. The Rust asked first, every run, for the same oldest deliveries, so forty
//   GitHub refuses starved every newer one for three days. Here a 404 (GitHub no longer has the
//   delivery) gives it up at once; another refusal counts no try, as in the Rust, but goes to
//   the back.
//
// Worst case, a run: `RUN_BUDGET`, 100 requests to GitHub, whatever GitHub answers (a page
// retried 5 times, each through 5 redirects, is 30 alone: the budget stops the run); 40 of them
// redeliveries. And 44 calls to D1: the secret, the place, one batch to take in, one a
// redelivery asked for, one prune. About 145 subrequests of a Worker's 1,000.
import {
  delivered,
  type GitHubError,
  GitHubNotFound,
  GitHubRateLimited,
  type HookDelivery,
  Hooks,
  isBudgetExceeded,
  RequestCount,
} from "@mergeloop/github";
import { MAX_DELIVERIES, type Place, Redeliveries } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { WebhookSecret } from "./WebhookSecret.ts";

/** The most redeliveries one run asks for: the rest stay pending for the next. */
export const REDELIVER_LIMIT = 40;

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
  /** Redeliveries GitHub took. */
  readonly redelivered: number;
  /** The listing stopped before the last seen: the next run goes on from where it stopped. */
  readonly catchingUp: boolean;
  /** Redeliveries GitHub refused, or that failed: still pending, no try counted, to the back. */
  readonly refused: number;
  /** Redeliveries of deliveries GitHub no longer has: given up. */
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
  catchingUp: false,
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

    // Where the last run left off: a catch-up goes on from its page, else from the newest.
    const place = yield* Effect.mapError(store.place, storeFailed);
    const catchUp = Option.getOrUndefined(place.catchUp);
    const listing = yield* Effect.result(hooks.deliveries(place.last, catchUp?.next));
    if (Result.isFailure(listing)) {
      const e = listing.failure;
      if (e instanceof GitHubRateLimited) {
        return { ...OFF, off: false, rateLimitedUntil: Option.some(e.until) };
      }
      if (isBudgetExceeded(e)) return { ...OFF, off: false, budgetSpent: true };
      return yield* new SweepFailed({ reason: reasonOf(e) });
    }
    const { reached, next } = listing.success;
    const deliveries: ReadonlyArray<HookDelivery> = listing.success.deliveries.slice(
      0,
      MAX_DELIVERIES,
    );
    // The top of what is being read: a catch-up's own, or this listing's newest.
    const top = catchUp?.top ?? deliveries[0]?.id;
    const nextPlace: Place =
      reached || Option.isNone(next) || top === undefined
        ? { last: top === undefined ? place.last : Option.some(top), catchUp: Option.none() }
        : { last: place.last, catchUp: Option.some({ top, next: next.value }) };
    const pending = yield* Effect.mapError(
      store.take(
        deliveries.map((d) => ({ id: d.id, guid: d.guid, delivered: delivered(d) })),
        now,
        REDELIVER_LIMIT,
        nextPlace,
      ),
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
        yield* Effect.mapError(store.sent(guid, now), storeFailed);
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
      // Differs from the Rust on purpose. GitHub no longer has it: given up at once. Refused
      // otherwise: no try, as in the Rust, but to the back, so the pending rotate.
      if (e instanceof GitHubNotFound) {
        gone++;
        yield* Effect.mapError(store.gone(guid, now), storeFailed);
      } else {
        refused++;
        yield* Effect.mapError(store.refused(guid, now), storeFailed);
      }
    }

    const pruned = yield* Effect.mapError(
      store.prune(Math.max(0, now - KEEP_MS), PRUNE_LIMIT),
      storeFailed,
    );
    return {
      off: false,
      listed: deliveries.length,
      catchingUp: Option.isSome(nextPlace.catchUp),
      redelivered,
      refused,
      gone,
      gaveUp: pending.gaveUp,
      more: pending.more,
      rateLimitedUntil,
      budgetSpent,
      pruned: pruned.deleted,
    };
  }).pipe(
    Effect.provideServiceEffect(
      RequestCount,
      Effect.sync(() => ({ count: 0, limit: options.budget })),
    ),
  );

/** One run, within `RUN_BUDGET`: what the cron calls. */
export const sweep = sweepWith({ budget: RUN_BUDGET });
