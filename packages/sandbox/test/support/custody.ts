// Custody for tests that do not look at it: a ledger and the model proxy's token kept in memory,
// and credentials that mint obviously fake tokens, an hour long, and revoke them.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as C from "../../src/custody.ts";
import type * as G from "../../src/grants.ts";
import * as JR from "../../src/JobRunner.ts";
import type * as Meter from "../../src/meter.ts";
import type * as P from "../../src/proxyToken.ts";
import type * as O from "../../src/RunnerObject.ts";

/** A storage's custody and proxy token, in memory. */
export const custodyStore = () => {
  let ledger: C.Ledger | undefined;
  let proxy: P.Held | undefined;
  let budget: G.Spent | undefined;
  let meter: Meter.Row | undefined;
  return {
    meter: Effect.sync(() => meter),
    putMeter: (m: Meter.Row | undefined) =>
      Effect.sync(() => {
        meter = m;
      }),
    custody: Effect.sync(() => ledger),
    putCustody: (l: C.Ledger) =>
      Effect.sync(() => {
        ledger = l;
      }),
    budget: Effect.sync(() => budget),
    putBudget: (b: G.Spent | undefined) =>
      Effect.sync(() => {
        budget = b;
      }),
    proxy: Effect.sync(() => proxy),
    putProxy: (h: P.Held | undefined) =>
      Effect.sync(() => {
        proxy = h;
      }),
  };
};

let minted = 0;
/** Credentials that mint a fake token for each credential, good for an hour from the test's clock. */
export const CREDENTIALS: JR.Credentials = {
  mint: (credential) =>
    Effect.map(Clock.currentTimeMillis, (now) =>
      JR.Did({ token: `fake-${credential}-${++minted}`, expiresAt: now + 3_600_000 }),
    ),
  revoke: () => Effect.succeed(JR.Did()),
};

/** A commit over `storage` for a test that runs the world itself: its transaction, at its time. */
export const commitOf =
  (storage: JR.Storage): O.Commit =>
  (f) =>
    storage.transaction(Effect.flatMap(Clock.currentTimeMillis, f));
