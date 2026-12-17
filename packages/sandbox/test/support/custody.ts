// Custody for tests that do not look at it: a ledger kept in memory, and credentials that mint
// obviously fake tokens, an hour long, and revoke them.
import * as Effect from "effect/Effect";
import type * as C from "../../src/custody.ts";
import * as JR from "../../src/JobRunner.ts";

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
/** Credentials that mint a fake token for each need, good for an hour from the real clock. */
export const CREDENTIALS: JR.Credentials = {
  mint: (need) =>
    Effect.sync(() =>
      JR.Did(
        Object.fromEntries(
          need.map((c) => [
            c,
            { token: `fake-${c}-${++minted}`, expiresAt: Date.now() + 3_600_000 },
          ]),
        ) as C.Tokens,
      ),
    ),
  revoke: () => Effect.succeed(JR.Did()),
};
