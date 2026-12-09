// `@mergeloop/handlers`: the ports of `@mergeloop/api/handlers` made real, group by group, each
// handler a port of its Rust handler. Here: sessions and sign-in with first-run setup
// (`crates/web/src/auth.rs`), the OAuth server for MCP clients (`oauth.rs`), and the workspace's
// settings (`api.rs`, `review.rs`). A package of its own, not `@mergeloop/api`: the API is the
// contract the MCP server, the typed client and the tests read, and stays free of the stores,
// the vault and the providers these handlers need.
//
// What holds, for every route of these groups, and what `test/` walks the routes to show:
//
// 1. It answers as the Rust does, for the same request and the same stored state: status, the
//    headers a client reads (cookies with every attribute, `Location`, `Retry-After`,
//    `WWW-Authenticate`, the pages' cache and frame headers) and the body's bytes. The auth and
//    OAuth routes hand `@mergeloop/auth`'s flows the parts the Rust's extractors read and write
//    out its `Reply` as it is; the settings routes encode through the route's own schema.
// 2. The caller's rights are the route's, checked by the route. A settings route is a call across
//    a workspace: `caller.workspace(id)`, so no caller and a setup session are 401 (the
//    middleware's `sign in first`), a GitHub token 403, a user of other workspaces 404. The auth
//    and OAuth routes take no `Caller`; each flow reads the session it needs.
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
//
// What stays 501: the repo's config and skill routes of `SettingsGroup`, which act on the repo on
// GitHub, and, under `ModelProviders.notPorted`, the routes that call out to a model provider.
import * as Layer from "effect/Layer";
import { AuthLive } from "./auth.ts";
import { OAuthLive } from "./oauth.ts";
import { ReviewSettingsLive } from "./reviewSettings.ts";
import { SettingsLive } from "./settings.ts";

export { AuthLive } from "./auth.ts";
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
export { HISTORY_DAYS, history, ReviewSettingsLive, settingsFrom } from "./reviewSettings.ts";
export { providerView, SettingsLive } from "./settings.ts";

/** The groups this package serves, by their name in `RoutesApi`. */
export const GROUPS = ["auth", "oauth", "settings", "reviewSettings"] as const;

/** Every port of `GROUPS`, real. */
export const HandlersLive = Layer.mergeAll(AuthLive, OAuthLive, SettingsLive, ReviewSettingsLive);
