// Who may use MergeLoop, and as whom: sessions, GitHub sign-in, login codes, the `Caller` of a
// request, the session view, the self-hosted App's creation, and the OAuth server MCP clients
// sign in through. A port of `crates/web/src/auth.rs` and `oauth.rs`.

export { Auth, type AuthShape } from "./Auth.ts";
export {
  APP_LIMITED,
  APP_LIMITER_DOWN,
  type AppBudget,
  type AppUse,
  LOOKUPS_LIMITED,
  spendApp,
} from "./appBudget.ts";
export {
  type AdminRepo,
  bearerCaller,
  type Caller,
  type CallerOps,
  isGitHubToken,
  type RepoOn,
  resolveCaller,
  type SignedIn,
  signedIn,
  tokenWorks,
} from "./caller.ts";
export { loginCode, redeem } from "./codes.ts";
export {
  type AnalyticsView,
  AuthConfig,
  type PricingView,
  SETUP_TOKEN_ENV,
  SetupToken,
  type SignedInEvent,
  secureCookies,
  strongSetupToken,
} from "./config.ts";
export { askPage, escapeHtml, shownClient, validUserCode } from "./consent.ts";
export * as Constants from "./constants.ts";
export { constantTimeEqual, hash, pkceChallenge, randomToken } from "./crypto.ts";
export { type Deps, deps, type Services } from "./deps.ts";
export {
  type AuthError,
  AuthInternal,
  AuthLimited,
  AuthRefused,
} from "./errors.ts";
export {
  cookie,
  type Headers,
  percentEncode,
  type Reply,
  readCookie,
  refusalReply,
  sessionToken,
  toResponse,
} from "./http.ts";
export {
  type Allowance,
  type BindingCall,
  callerKey,
  Limiter,
  LimiterDown,
  type LimiterShape,
  POLICIES,
  type Policy,
  scoped,
  TAKE_MS,
  TOKEN_KEY_LABEL,
  type Who,
} from "./Limiter.ts";
export { McpClient, mcpRedirect } from "./mcpClient.ts";
export { CallerMiddleware, CurrentCaller } from "./middleware.ts";
export { nameOf, validChallenge, validName } from "./oauth.ts";
export { hosted, loopback, redirectAllowed } from "./redirects.ts";
export { type Readable, readable, readableContains, readableId, Seen } from "./Seen.ts";
export { checkDue, type Deadline, deadline, stillValid } from "./sessions.ts";
export { installDestination, TOO_MANY_INSTALLATIONS } from "./signIn.ts";
export { SessionView } from "./views.ts";
