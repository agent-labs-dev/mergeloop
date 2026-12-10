// `@mergeloop/handlers`: the ports of `@mergeloop/api/handlers` made real, group by group, each
// handler a port of its Rust handler. Here: sessions and sign-in with first-run setup
// (`crates/web/src/auth.rs`), the OAuth server for MCP clients (`oauth.rs`), the workspace's
// settings (`api.rs`, `review.rs`), the queue's history and statistics (`api.rs`,
// `review_stats.rs`), and the workspace's plan with Stripe's webhook (`billing.rs`). A package
// of its own, not `@mergeloop/api`: the API is the contract the MCP server, the typed client and
// the tests read, and stays free of the stores, the vault and the providers these handlers need.
//
// What holds, for every route of these groups, and what `test/` walks the routes to show:
//
// 1. It answers as the Rust does, for the same request and the same stored state: status, the
//    headers a client reads (cookies with every attribute, `Location`, `Retry-After`,
//    `WWW-Authenticate`, the pages' cache and frame headers) and the body's bytes. The auth and
//    OAuth routes hand `@mergeloop/auth`'s flows the parts the Rust's extractors read and write
//    out its `Reply` as it is; the others encode through the route's own schema. A statistic
//    answers the Rust's numbers on the same rows: `test/fixtures/stats/` computes them with the
//    Rust's own code and compares every byte.
// 2. The caller's rights are the route's, checked by the route. A settings route is a call across
//    a workspace: `caller.workspace(id)`, so no caller and a setup session are 401 (the
//    middleware's `sign in first`), a GitHub token 403, a user of other workspaces 404. The auth
//    and OAuth routes take no `Caller`; each flow reads the session it needs. A history read is
//    of the caller's installation only, in every statement, and of the repos the user can read.
// 3. A tool call and the HTTP request give the same answer for the same caller and arguments:
//    a tool runs its route's own handler, through `@mergeloop/mcp`'s `Dispatch`.
// 4. No secret leaves: a settings view holds a secret's hint and time, never its value, and no
//    response, redirect or log line holds a key, a login, the App's key or a session's token.
// 5. A write is one store call, so a Worker cut between two awaits leaves no half-write. Two
//    routes write twice, where the vault holds one secret per call: `poll_chatgpt_login` and
//    `delete_chatgpt_login`, each saying at the write what a cut leaves; both are repeatable.
// 6. No handler reads `Date.now()`: the time is Effect's `Clock`, which `oneClock` fixes at the
//    request's first read, so the caller's middleware (`callerOnOneClock`), the flow, the handler
//    and the stores agree on it.
// 7. A read is bounded: each is one of `History`'s or `Billing`'s paged or capped reads, and a
//    handler that pages stops at a fixed number of pages. Each module says its worst case.
//
// What stays 501: the repo's config and skill routes of `SettingsGroup`, which act on the repo on
// GitHub; under `ModelProviders.notPorted`, the routes that call out to a model provider; under
// `Stripe.notPorted`, the billing routes that call Stripe; the queue's `lanes`, `open_pulls` and
// `events`, which read a repo's object and GitHub; GitHub's webhook. The changelog group is not
// here: its entries are built into the Rust's binary from `content/changelog/`, which the
// Worker's build does not bundle yet.
//
// Where the history routes differ from the Rust on purpose, each with the test that holds it:
//
// - A float sum's last digits: a step's mean, a run group's cost. Postgres sums one value at a
//   time in an order it does not promise; SQLite and D1 sum with compensation, and ours is the
//   exact sum rounded once where the Rust's is not (`stats.test.ts`). So on an exact tie in cost
//   the Rust's order of two models may differ, where its sum broke the tie and ours did not.
// - A 95th percentile on PostgreSQL built with fused multiply-add (arm64): its
//   `lo + (pos - floor) (hi - lo)` rounds once, ours (and the comparison's emulation, which is
//   not bit-exact for it) twice; 464 values of the comparison's histories differed by up to 28
//   units in the last place on such a build. Not visible at the dashboard's rounding.
// - Names in order: ASCII case set aside, then bytes; production's `en_US` collation also sets
//   punctuation aside at first, so `a-c` sorts before `ab` here and after there (`history.test.ts`:
//   "repos and developers are listed without regard to ASCII case").
// - A statistic keeps each period's 200 largest repos and authors, and its 200 largest groups of
//   agent runs, where the Rust keeps all; a repo a request names is always kept (`history.test.ts`:
//   "a repo asked for by name is in its own statistics, past the 200 largest").
// - The plan lists the first 10,000 seats, and logs that it stopped (`history.test.ts`: "the plan
//   lists its seats a page at a time, up to the cap").
// - A repo's history shows under the name GitHub gives it now, joined by its id; the Rust shows
//   the name each row was written with (`@mergeloop/workspace`'s tenancy tests).
import * as Layer from "effect/Layer";
import { AuthLive } from "./auth.ts";
import { BillingLive } from "./billing.ts";
import { OAuthLive } from "./oauth.ts";
import { QueueLive } from "./queue.ts";
import { ReviewSettingsLive } from "./reviewSettings.ts";
import { ReviewStatsLive } from "./reviewStats.ts";
import { SettingsLive } from "./settings.ts";
import { WebhooksLive } from "./webhooks.ts";

export { AuthLive } from "./auth.ts";
export {
  BillingLive,
  FAIR_USE_JOBS,
  FAIR_USE_PRS,
  PRICE_USD,
  SEAT_PAGE,
  SEAT_PAGES,
  TRIAL_DAYS,
} from "./billing.ts";
export { InstanceDefaults, RUST_DEFAULTS } from "./InstanceDefaults.ts";
export { Callers, Middlewares, mounted } from "./Mount.ts";
export { callerOnOneClock, fixedAt, oneClock, onOneClock, RequestInstant } from "./OneClock.ts";
export { CookieOrigin, CROSS_SITE, crossSite, Guards, NoStore, PRIVATE } from "./Origin.ts";
export { OAuthLive } from "./oauth.ts";
export {
  type ChatGptLogin,
  DeviceLogin,
  type KeyCheck,
  ModelProviders,
  ProviderFailed,
} from "./Providers.ts";
export { HISTORY_PAGE, llmStats, QueueLive } from "./queue.ts";
export { HISTORY_DAYS, history, ReviewSettingsLive, settingsFrom } from "./reviewSettings.ts";
export { ReviewStatsLive } from "./reviewStats.ts";
export {
  type CheckoutRequest,
  STRIPE_ENV,
  Stripe,
  type StripeApi,
  type StripeConfig,
  StripeFailed,
  stripeConfig,
} from "./Stripe.ts";
export { providerView, SettingsLive } from "./settings.ts";
export { stripeRoute, WebhooksLive } from "./webhooks.ts";

/** The groups this package serves, by their name in `RoutesApi`. */
export const GROUPS = [
  "auth",
  "oauth",
  "settings",
  "reviewSettings",
  "queue",
  "reviewStats",
  "billing",
  "webhooks",
] as const;

/** Every port of `GROUPS`, real. */
export const HandlersLive = Layer.mergeAll(
  AuthLive,
  OAuthLive,
  SettingsLive,
  ReviewSettingsLive,
  QueueLive,
  ReviewStatsLive,
  BillingLive,
  WebhooksLive,
);
