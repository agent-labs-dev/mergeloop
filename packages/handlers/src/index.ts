// `@mergeloop/handlers`: the ports of `@mergeloop/api/handlers` made real, group by group, each
// handler a port of its Rust handler. Here: sessions and sign-in with first-run setup
// (`crates/web/src/auth.rs`), the OAuth server for MCP clients (`oauth.rs`), the workspace's
// settings (`api.rs`, `review.rs`), the queue's history and statistics (`api.rs`,
// `review_stats.rs`), the workspace's plan with Stripe's webhook (`billing.rs`), and the repos on
// GitHub: the list, turning one on or off, a repo's config and agent skill read and changed by a
// PR (`api.rs`: `repos.ts`, `repoSettings.ts`). A package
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
//    The routes that call a model provider list their calls and cuts in `settings.ts`.
// 6. No handler reads `Date.now()`: the time is Effect's `Clock`, which `oneClock` fixes at the
//    request's first read, so the caller's middleware (`callerOnOneClock`), the flow, the handler
//    and the stores agree on it.
// 7. A read is bounded: each is one of `History`'s or `Billing`'s paged or capped reads, and a
//    handler that pages stops at a fixed number of pages. Each module says its worst case.
//
// 8. A repo route acts on GitHub with the token the Rust's does: reads, and the branch, commit
//    and PR a proposal makes, as the App's installation; a PR's labels as the caller, so GitHub
//    checks their rights. A right a write depends on is asked of GitHub at the write, with the
//    caller's own token, never from a cache: before the installation's first write for a
//    caller, whether they may push; before `set_repo` stores, whether they administer the repo,
//    a signed-in user as much as a token. A caller of another workspace reaches nothing; a GitHub
//    token reaches the repo it reads, and no write across a workspace. The walk checks each
//    request's GitHub calls for it (`onGitHub`).
// 9. A PR a repo route opens is never a surprise: its branch (`mergeloop/config`,
//    `mergeloop/skill`), title, body and files are the Rust's, byte for byte, as
//    `test/fixtures/proposals/` shows with the Rust's own code, but for a setting that would
//    break out of its code span in the body; MergeLoop's open PR is updated, never doubled.
//    MergeLoop's means: every open PR from the branch the App's bot's, and the branch's head a
//    commit GitHub verified as the bot's that MergeLoop recorded pushing to that very branch.
//    Anything else is never written to, nor labeled: 409, nothing written.
// 10. A branch is written only as it was read: absent, created and never updated; present,
//    moved from exactly the head read (`updateRefs`, `beforeOid`). No forced push. The PR is
//    written, and labeled, only while the branch holds the commit this request pushed, checked
//    before and after: a request overtaken by another proposal stops. Nothing written is read
//    back from GitHub. Three races wait for one writer a repo (`repoSettings.ts`, known gaps).
// 11. A repo write is safe to cut between any two calls (`repoSettings.ts` lists each route's
//    calls and what a cut after each leaves): no PR is half-made and then doubled, and nothing is
//    stored that GitHub does not show.
// 12. GitHub's rate limit answers 503 with `Retry-After`, a 5xx or any other failure 500
//    `internal error`, a refusal of the caller's labels 403 or the PR's note, a push GitHub
//    refuses (a ruleset) 409, `update_repo`'s failed proposal 502 or its `failed`, each in
//    MergeLoop's words: which step failed, for which repo. Nothing GitHub said reaches the
//    client but values this code owns; its text goes to the log. A list says nothing of a repo the
//    caller cannot read, not even how many. Each repo route runs within a budget of requests to
//    GitHub; each module states its worst.
// 13. A billing route that calls Stripe calls it as the Rust does, within its budget, never twice
//    for one charge, and the webhook stores only what Stripe says when asked: `Stripe.ts` states
//    the nine properties and `billing.ts` each route's worst case and what a cut leaves. The walk
//    runs them over a fake Stripe (`test/fakeStripe.ts`), its faults per route. Nothing Stripe
//    said reaches the client: Stripe failing is 502 `Stripe failed while MergeLoop {step}.`, its
//    words, the secrets struck out, in the log; GitHub's failures take the same way
//    (`upstream.ts`). The model providers' rule is stricter: nothing they say is kept at all.
// 14. A write across a workspace (`owners.ts`' `WRITES`: the model keys, the ChatGPT sign-in, the
//    repo defaults, the review settings, billing) is made on a personal account only by the
//    account itself, by id, always; on an organization, by an owner, once its owners approved the
//    App reading its members, and before that by anyone signed in who sees the workspace, as
//    before. GitHub is asked at each write, with the caller's own token. GitHub failing to say is
//    502, and nothing is written. Not in the Rust. `test/ownerRoutes.test.ts` fails a write route
//    of the table placed in no list; the owner walk (`test/ownerWalk.ts`) runs each as every kind
//    of caller the rule tells apart.
// 15. What callers share is limited per caller (`Limiter.ts`): the owner rule's writes that call
//    a shared service, 10 a minute, and a sign-in's polls, 60, counted after the rule
//    (`owners.ts`' `WRITES`); `/api/v1`, 84 a caller a minute (`v1.ts`). On a deployment,
//    Cloudflare's rate-limit bindings count them, per location.
//
// What stays 501: the queue's `open_pulls`, which reads GitHub as the caller; GitHub's webhook,
// which the Worker mounts itself. A PR's status (`/api/v1`, `pull_status`) and a repo's events
// read through `PullStatus`. The changelog's entries, which the Rust builds into its binary, are
// `changelog.json`, written from `content/changelog/` by `pnpm --filter @mergeloop/handlers changelog`.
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
//
// Where the repo routes differ from the Rust on purpose, each with the test that holds it:
//
// - Before the installation pushes a branch or opens a PR for a caller, GitHub says whether the
//   caller may push; the Rust lets any reader of a repo have MergeLoop push to it
//   (`walk.ts`: "settings.proposeRepoConfig/readOnly", and the `asksNoPush` fixture).
// - `set_repo` asks GitHub, now, which repository the name is and whether the caller administers
//   it, then which installation holds that repository now, and writes to that one, by GitHub's
//   id: after a name is reused, the repository of that name today; after a transfer to another
//   installation, 404, nothing written. The Rust asks nothing of a signed-in user, keeps a token's
//   yes 5 minutes, and writes by name (`guards.test.ts` 1, `repoIdentity.test.ts`; walk
//   "repos.setRepo/reused" and "/transferred"; `adminFromCache`, `writesTheStoredRow`).
// - A proposal writes only what is MergeLoop's: every open PR from the branch the bot's, whatever
//   its base; the branch's head verified, committed by `web-flow`, authored by the bot, and
//   recorded in `Pushes` as MergeLoop's push to that branch, so a person's squash-merge of a
//   MergeLoop PR or its commit of the other branch, pushed there, is not its own. The Rust force-pushes the branch and edits the first open PR from it whoever made
//   them. A route that would push to or label another's PR answers 409 first; a view names
//   MergeLoop's PR only while no other is open from its branch (`guards.test.ts` 2;
//   `ownership.test.ts`; `writesAnyBranch`, `anyBotIsOurs`, `authorOnly`,
//   `queuesHeadItDidNotMake`, `writesBeforeRefusing`).
// - The branch is created if read absent, else moved by `updateRefs` from the head read, the
//   Rust's own `update_branches`; the Rust's `propose_file` force-pushes it by REST. The PR is
//   written and labeled only while the branch holds this request's commit, and the PR is open
//   into the base read, checked before and after. A 5xx moving the branch is 500, only GitHub's
//   refusal 409 (`guards.test.ts` 4, `forcedPush`, `bodyElsewhere`, `refusesItsLeftovers`).
// - So a proposal reads before it writes, and after: the open PRs and the branch before the push
//   check and again at the write, the repo's id, the bot's login once, the branch again around
//   the PR's write, the PRs and the branch around the label (`objectsAt` reads each PR's author,
//   base and head too).
// - A value in a PR's body sits in a code span no backtick or line break leaves; the Rust writes
//   `` `v` `` whatever `v` holds. A request's label, models, commands and branches are bounded,
//   422, as the Rust's `check` does not (`guards.test.ts` 5, the fixtures' hostile cases).
// - A skill dir is written only where every step is absent or a dir, and the file absent or a
//   plain file, for setup's paths and an update's alike; the Rust's setup refuses only a link at
//   `skills`, and its `skill_copy` passes a submodule or a dir where the file is.
// - A stack of more than 10 PRs is not taken out of the queue: 409 before any label comes off.
// - `repos` lists from the caller's own listing, not the installation's: it says nothing of a
//   repo the caller cannot read; past 5,000 it is refused, 409, with no count, where the Rust
//   reads every page. It matches the store's rows by GitHub's id rather than the name, and shows
//   a suspended installation's repos off, as the queue runs them (`repos.test.ts`,
//   `countsUnreadable`).
// - After a route labels a PR, only a repo whose queue runs is woken (`RepoQueues.wake` in the
//   server): the Rust marked the PRs changed in its store for any repo. Another repo's PRs are
//   marked by their webhooks, and no object is made for it.
// - `update_repo`'s 502, and its `failed`, say which step failed for which repo in fixed words;
//   the Rust's show its `anyhow` chain, GitHub's answer in it. A push GitHub refuses is 409 in
//   fixed words; the Rust's shows GitHub's (`repoFailureBody.test.ts`, `guards.test.ts` 2; walk
//   "settingsFails", "skillFails", "pushRefused"; `showsGitHubsText`). A token GitHub refuses on
//   the push check is 401 `Sign in again first.`.
// - Each request mints the installation's token: the Rust's App keeps it across requests.
import * as Layer from "effect/Layer";
import { AgentReviewLive } from "./agentReview.ts";
import { AuthLive } from "./auth.ts";
import { BillingLive } from "./billing.ts";
import { ChangelogLive } from "./changelogRoute.ts";
import { NeedLive } from "./need.ts";
import { OAuthLive } from "./oauth.ts";
import { PullsLive } from "./pulls.ts";
import { QueueLive } from "./queue.ts";
import { ReposLive } from "./repos.ts";
import { ReviewSettingsLive } from "./reviewSettings.ts";
import { ReviewStatsLive } from "./reviewStats.ts";
import { SettingsLive } from "./settings.ts";
import { V1Live } from "./v1Routes.ts";
import { WebhooksLive } from "./webhooks.ts";

export {
  AgentReviewLive,
  AUTHOR_REVIEW_RETRIES,
  type ReviewRead,
  repliesHeld,
  reviewRead,
  reviewView,
} from "./agentReview.ts";
export { AuthLive } from "./auth.ts";
export {
  BillingLive,
  type BillingServices,
  CHECKOUT_CALLS,
  CHECKOUT_MS,
  CHECKOUT_STRIPE_CALLS,
  CREATE_ROUNDS,
  EXPIRES,
  FAIR_USE_JOBS,
  FAIR_USE_PRS,
  PRICE_USD,
  RELEASE_MS as SEAT_SYNC_RELEASE_MS,
  SEAT_PAGE,
  SEAT_PAGES,
  SYNC_CALLS,
  SYNC_HOLD_MS,
  SYNC_MS,
  SYNC_PAGE,
  syncSeats,
  TRIAL_DAYS,
  WEBHOOK_CALLS,
  WEBHOOK_MS,
  WEBHOOK_WRITES,
} from "./billing.ts";
export { ChangelogLive } from "./changelogRoute.ts";
export { InstanceDefaults, RUST_DEFAULTS } from "./InstanceDefaults.ts";
export {
  type Allowance,
  APP_LIMITED,
  APP_LIMITER_DOWN,
  type BindingCall,
  callerKey,
  Limiter,
  LimiterDown,
  type LimiterShape,
  LOOKUPS_LIMITED,
  POLICIES,
  type Policy,
  scoped,
  spendApp,
  TAKE_MS,
  TOKEN_KEY_LABEL,
} from "./Limiter.ts";
export { laneView, repoLanes, STEP_EVENTS } from "./laneViews.ts";
export {
  answerOf,
  CredentialsFailed,
  digestOf,
  FALLBACK_MIN_SECS,
  FRESH_FOR_SECS,
  fromAnswer,
  type LoginGrant,
  type ModelCredential,
  ModelCredentials,
  RENEWAL_BACKOFF_SECS,
  type RenewalAnswer,
  RenewalFailed,
  Renewals,
  WRITE_RETRIES,
} from "./ModelCredentials.ts";
export { Callers, Middlewares, mounted } from "./Mount.ts";
export { EVENTS_READ, MAX_WAIT, NeedLive, type NeedRead, POLL_MS } from "./need.ts";
export { callerOnOneClock, fixedAt, oneClock, onOneClock, RequestInstant } from "./OneClock.ts";
export {
  CookieOrigin,
  CROSS_SITE,
  crossSite,
  Guards,
  NoStore,
  OWN_CACHE_CONTROL,
} from "./Origin.ts";
export { OAuthLive } from "./oauth.ts";
export {
  ACCOUNT_ONLY,
  type Approval,
  asTheApp,
  type CallerToken,
  type Count,
  countWrites,
  decide,
  decideWith,
  LIMITER_DOWN,
  OWNER_ONLY,
  OWNER_STEP,
  Owners,
  type OwnersShape,
  POLLS_LIMITED,
  RULE_DEADLINE_MS,
  SSO_REQUIRED,
  type Target,
  theCallersListing,
  WRITES,
  WRITES_LIMITED,
  type Write,
} from "./owners.ts";
export {
  type ChatGptLogin,
  DeviceLogin,
  type Grant,
  HOSTS,
  type KeyCheck,
  ModelProviders,
  type Polled,
  ProviderFailed,
  REFRESH_REFUSALS,
  RefreshRefused,
  StoredLogin,
} from "./Providers.ts";
export {
  gateLive,
  type LastExit,
  PullStatus,
  PullStatusFailed,
  type QueueEvent,
  type QueueRead,
  queueEvents,
  queueOf,
  queueRead,
} from "./pullStatus.ts";
export { PullsLive } from "./pulls.ts";
export {
  HISTORY_PAGE,
  LANES_AT_ONCE,
  llmStats,
  type PostRetry,
  QueueLanes,
  QueueLanesFailed,
  QueueLive,
} from "./queue.ts";
export { prefixes, ROUTER_CONFIG, SERVER_PREFIXES, serverOwns } from "./RouterPaths.ts";
export { appKeyOf, GitHubAccess, QueueWake } from "./repoGitHub.ts";
export { BUDGETS } from "./repoSettings.ts";
export { REPO_PAGE, REPO_PAGES, REPOS_BUDGET, ReposLive } from "./repos.ts";
export { HISTORY_DAYS, history, ReviewSettingsLive, settingsFrom } from "./reviewSettings.ts";
export { ReviewStatsLive } from "./reviewStats.ts";
export {
  type CheckoutSession,
  PAGE as STRIPE_PAGE,
  STRIPE_ENV,
  Stripe,
  type StripeApi,
  type StripeConfig,
  StripeFailed,
  SUBSCRIPTION_PAGES,
  type SubscriptionNow,
  stripeConfig,
} from "./Stripe.ts";
export { ATTEMPTS, budgetSpent, StripeBudget, withBudget } from "./StripeHttp.ts";
export { providerView, SettingsLive } from "./settings.ts";
export { V1_LIMITED, V1BudgetLive } from "./v1.ts";
export { MAX_BATCH, numbersOf, V1Live } from "./v1Routes.ts";
export { stripeRoute, WebhooksLive } from "./webhooks.ts";

/** The groups this package serves, by their name in `RoutesApi`. */
export const GROUPS = [
  "auth",
  "oauth",
  "settings",
  "repos",
  "reviewSettings",
  "queue",
  "reviewStats",
  "billing",
  "webhooks",
  "changelog",
  "v1",
  "pulls",
  "agentReview",
  "need",
] as const;

/** Every port of `GROUPS`, real. */
export const HandlersLive = Layer.mergeAll(
  AuthLive,
  OAuthLive,
  SettingsLive,
  ReposLive,
  ReviewSettingsLive,
  QueueLive,
  ReviewStatsLive,
  BillingLive,
  WebhooksLive,
  ChangelogLive,
  V1Live,
  PullsLive,
  AgentReviewLive,
  NeedLive,
);
