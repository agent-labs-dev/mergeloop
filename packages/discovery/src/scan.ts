// The periodic full pass: the loop of `discover_once` in `crates/mergepatrol/src/queue.rs`, which
// read every installation every pass. Here it reads none: it asks. It lists the App's
// installations a page at a time and asks for each to be read again; at the last page, in the
// same batch, it asks for every installation the workspace keeps anything of as well, so one
// GitHub no longer lists is read, and found gone, too. The drain serves them, bounded, like any
// other ask.
//
// It holds the one run, as the drain does, and as the App (a first run confirms its App first, as
// the drain does: `confirmApp`): its writes are asks and its page, but
// a scan of another App would ask for this App's installations under its answers, and two scans
// at once would move one page twice. Held by a drain, it does nothing this time.
//
// It keeps its place: the next page in `Discovered`, moved in the same batch as a page's asks. A
// run that stops (its budget, a rate limit, a failure) starts the next at the page it stopped at.
// A page shifted by an installation made or deleted between two runs may miss one for a pass; the
// next pass, or its own delivery, asks for it.
//
// Bounded: GitHub, `SCAN_PAGES` pages, each one request, within `SCAN_BUDGET` with its retries;
// D1, the hold, the page, one a page, and the release: `SCAN_PAGES + 3`.
import {
  type Counter,
  GitHubRateLimited,
  Installations,
  isBudgetExceeded,
  RequestCount,
} from "@mergeloop/github";
import { Discovered } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { confirmApp, HOLD_MS, otherApp } from "./drain.ts";

/** The most pages of installations one scan reads: 5,000 installations. */
export const SCAN_PAGES = 50;

/** The most requests to GitHub one scan sends. */
export const SCAN_BUDGET = 100;

export interface Scanned {
  /** Another run held the one run: nothing was done. */
  readonly held: boolean;
  /** Installations asked for from GitHub's pages. */
  readonly listed: number;
  /** The scan reached the last page, asked for every known installation, and starts over. */
  readonly wrapped: boolean;
  readonly rateLimitedUntil: Option.Option<DateTime.Utc>;
  readonly budgetSpent: boolean;
  readonly requests: number;
}

/**
 * A scan failed: what it asked for is kept, and the next starts at the page it stopped at; or it
 * is not the App discovery first ran as, and did nothing.
 */
export class ScanFailed extends Schema.TaggedError<ScanFailed>()("ScanFailed", {
  reason: Schema.String,
}) {}

export interface ScanOptions {
  readonly budget: number;
  readonly pages: number;
  readonly holder: string;
}

/** One scan at `now`. */
export const scanWith = (
  now: number,
  options: ScanOptions,
): Effect.Effect<Scanned, ScanFailed, Installations | Discovered> =>
  Effect.suspend(() => {
    const counter: Counter = { count: 0, limit: options.budget };
    return Effect.gen(function* () {
      const gh = yield* Installations;
      const store = yield* Discovered;
      const storeFailed = (e: { readonly message: string }) =>
        new ScanFailed({ reason: e.message });
      let listed = 0;
      const result = (
        wrapped: boolean,
        until: Option.Option<DateTime.Utc>,
        budgetSpent: boolean,
      ): Scanned => ({
        held: false,
        listed,
        wrapped,
        rateLimitedUntil: until,
        budgetSpent,
        requests: counter.count,
      });
      const hold = yield* Effect.mapError(
        store.hold(options.holder, gh.appId, now, now + HOLD_MS),
        storeFailed,
      );
      if (hold._tag === "OtherApp") {
        const reason = otherApp(hold.appId, gh.appId);
        yield* Effect.logError(reason);
        return yield* new ScanFailed({ reason });
      }
      if (hold._tag === "Busy") return { ...result(false, Option.none(), false), held: true };
      const body = Effect.gen(function* () {
        // No App kept yet: this one is confirmed first, or nothing is done.
        if (hold._tag === "Unclaimed") {
          const confirmed = yield* Effect.mapError(
            confirmApp(gh, store, options.holder),
            storeFailed,
          );
          if (confirmed._tag === "Stopped") {
            return result(false, confirmed.until, Option.isNone(confirmed.until));
          }
          if (confirmed._tag === "Refused") {
            yield* Effect.logError(confirmed.reason);
            return yield* new ScanFailed({ reason: confirmed.reason });
          }
        }
        let page = yield* Effect.mapError(store.scanPage, storeFailed);
        for (let n = 0; n < options.pages; n++) {
          const read = yield* Effect.result(gh.page(page));
          if (Result.isFailure(read)) {
            const e = read.failure;
            if (e instanceof GitHubRateLimited) return result(false, Option.some(e.until), false);
            if (isBudgetExceeded(e)) return result(false, Option.none(), true);
            return yield* new ScanFailed({ reason: `installations page ${page}: ${e._tag}` });
          }
          const ids = read.success.installations.map((i) => i.id);
          listed += ids.length;
          if (read.success.last) {
            yield* Effect.mapError(store.askLast(options.holder, ids, now), storeFailed);
            return result(true, Option.none(), false);
          }
          page += 1;
          yield* Effect.mapError(store.askPage(options.holder, ids, page, now), storeFailed);
        }
        return result(false, Option.none(), false);
      });
      return yield* body.pipe(Effect.ensuring(Effect.ignore(store.release(options.holder))));
    }).pipe(Effect.provideService(RequestCount, counter));
  });

/** One scan, within `SCAN_PAGES` and `SCAN_BUDGET`, at the time read once here. */
export const scan: Effect.Effect<Scanned, ScanFailed, Installations | Discovered> = Effect.flatMap(
  Clock.currentTimeMillis,
  (now) => scanWith(now, { budget: SCAN_BUDGET, pages: SCAN_PAGES, holder: crypto.randomUUID() }),
);
