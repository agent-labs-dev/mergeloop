// The App's credential, spent for a caller: every workspace on the deployment shares the App's
// GitHub rate limit, and each workspace its installation's. So each call that would ask GitHub as
// the App, or with an installation's token, for a caller first takes one of that caller's
// allowance (`Limiter.ts`): `lookups` for the caller's check asking which installation holds a
// repo, `app` for the rest. Taken before the App is asked, so a caller past it costs the App
// nothing; keyed by who the caller is, so no caller spends another's.
import * as Effect from "effect/Effect";
import { type AuthRefused, refused } from "./errors.ts";
import {
  callerKey,
  LimiterDown,
  type LimiterShape,
  POLICIES,
  type Policy,
  scoped,
  TOKEN_KEY_LABEL,
  type Who,
} from "./Limiter.ts";
import { networkOf } from "./network.ts";

/** What a caller past their minute's `app` allowance is told. */
export const APP_LIMITED =
  "You have asked MergeLoop to read or write GitHub for you too often this minute: try again in a minute.";
/** What a caller past their minute's `lookups` allowance is told. */
export const LOOKUPS_LIMITED =
  "You have asked about too many repositories this minute: try again in a minute.";
/** What a caller is told when the limiter cannot count: nothing was asked of GitHub. */
export const APP_LIMITER_DOWN = "MergeLoop could not count this request: try again in a moment.";

/** A use of the App's credential for a caller: what it spends. */
export type AppUse = "app" | "lookups";

/** What `spendApp` needs: the limiter, the deployment's URL, and a token's keyed digest. */
export interface AppBudget {
  readonly limiter: LimiterShape;
  readonly publicUrl: string;
  readonly keyedDigest: (label: string, data: string) => Effect.Effect<string, unknown>;
}

/**
 * One of `key`'s `policy` allowance, `key` already the caller's: past it, 429 with
 * `Retry-After` and `limited`; the limiter failing, 503 after 10 seconds, logged.
 */
export const spend = (
  budget: AppBudget,
  key: Effect.Effect<string, LimiterDown>,
  policy: Policy,
  limited: string,
): Effect.Effect<void, AuthRefused> =>
  Effect.gen(function* () {
    const down = (reason: string) =>
      Effect.andThen(
        Effect.logError("the limiter could not count").pipe(
          Effect.annotateLogs({ reason, policy }),
        ),
        Effect.fail(refused(503, APP_LIMITER_DOWN, 10)),
      );
    const k = yield* key.pipe(Effect.catchTag("LimiterDown", (e) => down(e.reason)));
    const allowed = yield* budget.limiter
      .take(policy, scoped(budget.publicUrl, k))
      .pipe(Effect.catchTag("LimiterDown", (e) => down(e.reason)));
    if (!allowed) return yield* refused(429, limited, POLICIES[policy].periodSecs);
  });

/**
 * One of `who`'s `use` allowance, before the App is asked for them: past it, 429 with
 * `Retry-After`; the limiter failing, 503 after 10 seconds, logged. Either way nothing is asked.
 */
export const spendApp = (
  budget: AppBudget,
  who: Who,
  use: AppUse,
): Effect.Effect<void, AuthRefused> =>
  spend(
    budget,
    callerKey(who, (t: string) => budget.keyedDigest(TOKEN_KEY_LABEL, t)),
    use,
    use === "lookups" ? LOOKUPS_LIMITED : APP_LIMITED,
  );

/** The label of a network's keyed digest. */
export const ADDRESS_KEY_LABEL = "limiter-network-v1";

/**
 * The network a request came from as a limiter's key (`networkOf`: an IPv4 address, an IPv6 /64),
 * by a digest only this deployment can make, of `CF-Connecting-IP`: the address Cloudflare saw the
 * request come from. A request without it, or with a value that is no address, shares one key,
 * `address:none`. On Cloudflare the header is always an address, so only requests that reach the
 * Worker some other way share it: local dev, or a zone that strips the header, where those callers
 * can then hold up one another's sign-ins, and no one else's.
 */
export const addressKey = (
  budget: AppBudget,
  address: string | undefined,
): Effect.Effect<string, LimiterDown> => {
  const network = address === undefined ? undefined : networkOf(address);
  return network === undefined
    ? Effect.succeed("address:none")
    : budget.keyedDigest(ADDRESS_KEY_LABEL, network).pipe(
        Effect.map((d) => `address:${d}`),
        Effect.mapError(
          () => new LimiterDown({ reason: "an address's key could not be computed" }),
        ),
      );
};
