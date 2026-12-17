// Custody for tests that do not look at it: a ledger kept in memory, and credentials that mint
// obviously fake tokens, an hour long, and revoke them.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type * as C from "../../src/custody.ts";
import * as JR from "../../src/JobRunner.ts";
import type * as O from "../../src/RunnerObject.ts";

/** A storage's custody, in memory. */
export const custodyStore = () => {
  let ledger: C.Ledger | undefined;
  return {
    custody: Effect.sync(() => ledger),
    putCustody: (l: C.Ledger) =>
      Effect.sync(() => {
        ledger = l;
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
