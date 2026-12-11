// The fair-use counts no window reads any more, deleted: the Rust's `Billing::prune`, run by the
// server's `prune` cron each hour. A count is kept `KEEP_MS`, a day as in the Rust, far past the
// hour the gate reads, so a prune never deletes a count a window still holds.
import type { StoreError } from "@mergeloop/store/errors";
import { Billing, type Swept } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { FAIR_USE_WINDOW_MS } from "./Gate.ts";

/** How long a count is kept. */
export const KEEP_MS = 24 * FAIR_USE_WINDOW_MS;

/** Rows a statement deletes, and statements a run makes: at most 10,000 rows a run. */
export const PRUNE_BATCH = 500;
export const PRUNE_BATCHES = 20;

/** Deletes the counts older than `KEEP_MS`, at most `PRUNE_BATCHES` statements of `PRUNE_BATCH`. */
export const pruneCounts: Effect.Effect<Swept, StoreError, Billing> = Effect.gen(function* () {
  const billing = yield* Billing;
  const before = (yield* Clock.currentTimeMillis) - KEEP_MS;
  let deleted = 0;
  let remaining = 0;
  for (let i = 0; i < PRUNE_BATCHES; i++) {
    const swept = yield* billing.pruneFairUse(before, PRUNE_BATCH);
    deleted += swept.deleted;
    remaining = swept.remaining;
    if (remaining === 0) break;
  }
  return { deleted, remaining };
});
