// Every route of this package's groups, as a request a walk sends, and every kind of caller.
// Derived from `RoutesApi`, so a route added to a group and left out here fails the walk.
import { RoutesApi } from "@mergeloop/api/routes";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { GROUPS } from "../src/index.ts";
import { CURSOR_IN_PAGE, REPOS, WS2_CURSOR } from "./seed.ts";

/** The key the walk's provider refuses. */
export const REFUSED_KEY = "sk-the-provider-refuses-this";

/** Who calls: each a way of sending a request, as a browser or an agent does. */
export const KINDS = ["none", "setup", "user", "other", "token"] as const;
export type Kind = (typeof KINDS)[number];

/**
 * Each caller's credential, long and distinct, so finding one in an answer or a log means it
 * leaked. A user's GitHub token, as the session keeps it sealed, is `ghu_` and their session's.
 */
export const TOKENS = {
  user: "PLANTED0user0session0token0a1",
  other: "PLANTED0other0session0token0b2",
  setup: "PLANTED0setup0session0token0c3",
  /** The session the seed's MCP sign-in would hand over. */
  mcp: "PLANTED0mcp0session0token0d4",
  token: "ghp_PLANTED0github0token0e5",
} as const;

/** The consent secret of the browser the user signed in with: 32 characters, as `ask` keeps. */
export const BROWSER = "BROWSER0secret0of0the0walk0x0032";

/** In a path or a body, the consent request the walk's seed made. */
export const REQUEST = "{request}";

/**
 * The headers a request of `kind` carries. Sessions ride in the cookie, a token as a bearer; the
 * user's browser also holds the consent secret of the sign-in the seed started.
 */
export const headersOf = (kind: Kind): Record<string, string> => {
  switch (kind) {
    case "none":
      return {};
    case "setup":
      return { cookie: `mp_session=${TOKENS.setup}` };
    case "user":
      return { cookie: `mp_session=${TOKENS.user}; mp_consent=${BROWSER}` };
    case "other":
      return { cookie: `mp_session=${TOKENS.other}` };
    case "token":
      return { authorization: `Bearer ${TOKENS.token}` };
  }
};

/** The bearer an MCP client of `kind` sends; `none` sends none. */
export const bearerOf = (kind: Kind): string | undefined =>
  kind === "none" ? undefined : TOKENS[kind];

export interface Route {
  readonly group: (typeof GROUPS)[number];
  readonly endpoint: string;
  /** A second request to the same route, in another case: its rule is `group.endpoint/variant`. */
  readonly variant?: string;
  readonly method: string;
  /** A path that names workspace 1. */
  readonly path: string;
  /** A body the route's extractor takes. */
  readonly body?: { readonly type: string; readonly text: string };
  /** The tool's arguments for the same request, when the route is a tool's. */
  readonly tool?: { readonly name: string; readonly args: Record<string, unknown> };
}

const json = (v: unknown) => ({ type: "application/json", text: JSON.stringify(v) });
const form = (s: string) => ({ type: "application/x-www-form-urlencoded", text: s });

const DEFAULTS = {
  label: "mergeloop",
  batch_size: 4,
  provider: "anthropic",
  model: "claude-opus-5-5",
  effort: "high",
  fix_ci: true,
  fix_ci_attempts: 2,
};
const REVIEW = { enabled: false, bars: [{ kind: "security", bar: 90 }], depth: "deep" };
const REPO_SETTINGS = {
  ...DEFAULTS,
  verify: [],
  branches: [],
};

/** The request each route is walked with. */
export const ROUTES: ReadonlyArray<Route> = [
  {
    group: "auth",
    endpoint: "session",
    method: "GET",
    path: "/api/session",
    tool: { name: "get_session", args: {} },
  },
  {
    group: "auth",
    endpoint: "unlock",
    method: "POST",
    path: "/api/setup/unlock",
    body: json({ token: "x" }),
  },
  {
    group: "auth",
    endpoint: "startManifest",
    method: "POST",
    path: "/api/setup/manifest",
    body: json({ owner: "o", organization: true }),
  },
  {
    group: "auth",
    endpoint: "manifestCallback",
    method: "GET",
    path: "/setup/callback?code=c&state=s",
  },
  {
    group: "auth",
    endpoint: "installed",
    method: "GET",
    path: "/setup/installed?installation_id=1",
  },
  { group: "auth", endpoint: "login", method: "GET", path: "/auth/login?installation_id=1" },
  {
    group: "auth",
    endpoint: "loginCallback",
    method: "GET",
    path: "/auth/callback?code=c&state=s",
  },
  { group: "auth", endpoint: "logout", method: "POST", path: "/auth/logout" },
  {
    group: "oauth",
    endpoint: "resource",
    method: "GET",
    path: "/.well-known/oauth-protected-resource",
  },
  {
    group: "oauth",
    endpoint: "resourceMcp",
    method: "GET",
    path: "/.well-known/oauth-protected-resource/mcp",
  },
  {
    group: "oauth",
    endpoint: "server",
    method: "GET",
    path: "/.well-known/oauth-authorization-server",
  },
  {
    group: "oauth",
    endpoint: "register",
    method: "POST",
    path: "/oauth/register",
    body: json({ redirect_uris: ["http://127.0.0.1:9/cb"], client_name: "Walk" }),
  },
  {
    group: "oauth",
    endpoint: "authorize",
    method: "GET",
    path: "/oauth/authorize?response_type=code&client_id=x&redirect_uri=http%3A%2F%2F127.0.0.1%3A9%2Fcb&state=s&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256",
  },
  {
    group: "oauth",
    endpoint: "token",
    method: "POST",
    path: "/oauth/token",
    body: form("grant_type=authorization_code&code=nope&code_verifier=v"),
  },
  { group: "oauth", endpoint: "consent", method: "GET", path: `/oauth/consent?request=${REQUEST}` },
  {
    group: "oauth",
    endpoint: "answer",
    method: "POST",
    path: "/oauth/consent",
    body: form(`request=${REQUEST}&decision=allow`),
  },
  {
    group: "settings",
    endpoint: "repoConfig",
    method: "GET",
    path: "/api/w/1/repos/o/r/config",
    tool: { name: "get_repo_config", args: { workspace: 1, repo: "o/r" } },
  },
  {
    group: "settings",
    endpoint: "proposeRepoConfig",
    method: "PUT",
    path: "/api/w/1/repos/o/r/config",
    body: json(REPO_SETTINGS),
    tool: {
      name: "propose_repo_config",
      args: { workspace: 1, repo: "o/r", settings: REPO_SETTINGS },
    },
  },
  {
    group: "settings",
    endpoint: "repoSkill",
    method: "GET",
    path: "/api/w/1/repos/o/r/skill",
    tool: { name: "get_repo_skill", args: { workspace: 1, repo: "o/r" } },
  },
  {
    group: "settings",
    endpoint: "updateRepoSkill",
    method: "POST",
    path: "/api/w/1/repos/o/r/skill",
    tool: { name: "update_repo_skill", args: { workspace: 1, repo: "o/r" } },
  },
  {
    group: "settings",
    endpoint: "updateRepo",
    method: "POST",
    path: "/api/w/1/repos/o/r/update",
    tool: { name: "update_repo", args: { workspace: 1, repo: "o/r" } },
  },
  {
    group: "settings",
    endpoint: "repoDefaults",
    method: "GET",
    path: "/api/w/1/settings/repo-defaults",
    tool: { name: "get_repo_defaults", args: { workspace: 1 } },
  },
  {
    group: "settings",
    endpoint: "setRepoDefaults",
    method: "PUT",
    path: "/api/w/1/settings/repo-defaults",
    body: json(DEFAULTS),
    tool: { name: "set_repo_defaults", args: { workspace: 1, defaults: DEFAULTS } },
  },
  {
    group: "settings",
    endpoint: "settings",
    method: "GET",
    path: "/api/w/1/settings",
    tool: { name: "get_settings", args: { workspace: 1 } },
  },
  {
    group: "settings",
    endpoint: "setApiKey",
    method: "PUT",
    path: "/api/w/1/settings/api-keys/anthropic",
    body: json({ value: "sk-ant-PLANTED0anthropic0key0w4" }),
    tool: {
      name: "set_api_key",
      args: { workspace: 1, provider: "anthropic", value: "sk-ant-PLANTED0anthropic0key0w4" },
    },
  },
  {
    group: "settings",
    endpoint: "setApiKey",
    variant: "refused",
    method: "PUT",
    path: "/api/w/1/settings/api-keys/anthropic",
    body: json({ value: REFUSED_KEY }),
    tool: {
      name: "set_api_key",
      args: { workspace: 1, provider: "anthropic", value: REFUSED_KEY },
    },
  },
  {
    group: "settings",
    endpoint: "deleteApiKey",
    method: "DELETE",
    path: "/api/w/1/settings/api-keys/anthropic",
    tool: { name: "delete_api_key", args: { workspace: 1, provider: "anthropic" } },
  },
  {
    group: "settings",
    endpoint: "startChatgptLogin",
    method: "POST",
    path: "/api/w/1/settings/chatgpt",
    tool: { name: "start_chatgpt_login", args: { workspace: 1 } },
  },
  {
    group: "settings",
    endpoint: "deleteChatgptLogin",
    method: "DELETE",
    path: "/api/w/1/settings/chatgpt",
    tool: { name: "delete_chatgpt_login", args: { workspace: 1 } },
  },
  {
    group: "settings",
    endpoint: "pollChatgptLogin",
    method: "POST",
    path: "/api/w/1/settings/chatgpt/poll",
    tool: { name: "poll_chatgpt_login", args: { workspace: 1 } },
  },
  {
    group: "reviewSettings",
    endpoint: "reviewSettings",
    method: "GET",
    path: "/api/w/1/settings/review",
    tool: { name: "get_review_settings", args: { workspace: 1 } },
  },
  {
    group: "reviewSettings",
    endpoint: "setReviewSettings",
    method: "PUT",
    path: "/api/w/1/settings/review",
    body: json(REVIEW),
    tool: { name: "set_review_settings", args: { workspace: 1, settings: REVIEW } },
  },
  {
    group: "queue",
    endpoint: "lanes",
    method: "GET",
    path: "/api/w/1/lanes",
    tool: { name: "list_queue", args: { workspace: 1 } },
  },
  {
    group: "queue",
    endpoint: "openPulls",
    method: "GET",
    path: "/api/w/1/pulls",
    tool: { name: "list_open_pulls", args: { workspace: 1 } },
  },
  {
    group: "queue",
    endpoint: "events",
    method: "GET",
    path: "/api/w/1/events?repo=o/r",
    tool: { name: "list_events", args: { workspace: 1, repo: "o/r" } },
  },
  {
    group: "queue",
    endpoint: "events",
    variant: "otherRepo",
    method: "GET",
    path: `/api/w/1/events?repo=${REPOS.other.name}`,
    tool: { name: "list_events", args: { workspace: 1, repo: REPOS.other.name } },
  },
  {
    group: "queue",
    endpoint: "events",
    variant: "unread",
    method: "GET",
    path: `/api/w/1/events?repo=${REPOS.unread.name}`,
    tool: { name: "list_events", args: { workspace: 1, repo: REPOS.unread.name } },
  },
  {
    group: "queue",
    endpoint: "history",
    method: "GET",
    path: "/api/w/1/history?days=30",
    tool: { name: "list_history", args: { workspace: 1, days: 30 } },
  },
  {
    group: "queue",
    endpoint: "history",
    variant: "otherRepo",
    method: "GET",
    path: `/api/w/1/history?days=30&repo=${REPOS.other.name}`,
    tool: { name: "list_history", args: { workspace: 1, days: 30, repo: REPOS.other.name } },
  },
  {
    group: "queue",
    endpoint: "history",
    variant: "unread",
    method: "GET",
    path: `/api/w/1/history?days=30&repo=${REPOS.unread.name}`,
    tool: { name: "list_history", args: { workspace: 1, days: 30, repo: REPOS.unread.name } },
  },
  {
    group: "queue",
    endpoint: "history",
    variant: "cursor",
    method: "GET",
    path: `/api/w/1/history?days=30&before=${WS2_CURSOR}`,
    tool: { name: "list_history", args: { workspace: 1, days: 30, before: WS2_CURSOR } },
  },
  // A second page, with each filter: none of its rows may fail the filter.
  ...(
    [
      ["outcome", { outcome: "ejected" }],
      ["author", { author: "bob" }],
      ["repo", { repo: REPOS.other.name }],
    ] as const
  ).map(
    ([variant, filter]): Route => ({
      group: "queue",
      endpoint: "history",
      variant: `cursor+${variant}`,
      method: "GET",
      path: `/api/w/1/history?days=30&before=${CURSOR_IN_PAGE}&${new URLSearchParams(filter)}`,
      tool: {
        name: "list_history",
        args: { workspace: 1, days: 30, before: CURSOR_IN_PAGE, ...filter },
      },
    }),
  ),
  {
    group: "queue",
    endpoint: "historyStats",
    method: "GET",
    path: "/api/w/1/history/stats?days=30",
    tool: { name: "get_history_stats", args: { workspace: 1, days: 30 } },
  },
  {
    group: "queue",
    endpoint: "historyStats",
    variant: "otherRepo",
    method: "GET",
    path: `/api/w/1/history/stats?days=30&repo=${REPOS.other.name}`,
    tool: {
      name: "get_history_stats",
      args: { workspace: 1, days: 30, repo: REPOS.other.name },
    },
  },
  {
    group: "reviewStats",
    endpoint: "reviewStats",
    method: "GET",
    path: "/api/w/1/history/review?days=30",
    tool: { name: "get_review_stats", args: { workspace: 1, days: 30 } },
  },
  {
    group: "reviewStats",
    endpoint: "reviewStats",
    variant: "otherRepo",
    method: "GET",
    path: `/api/w/1/history/review?days=30&repo=${REPOS.other.name}`,
    tool: { name: "get_review_stats", args: { workspace: 1, days: 30, repo: REPOS.other.name } },
  },
  {
    group: "billing",
    endpoint: "billing",
    method: "GET",
    path: "/api/w/1/billing",
    tool: { name: "get_billing", args: { workspace: 1 } },
  },
  {
    group: "billing",
    endpoint: "checkout",
    method: "POST",
    path: "/api/w/1/billing/checkout",
    tool: { name: "start_checkout", args: { workspace: 1 } },
  },
  {
    group: "billing",
    endpoint: "portal",
    method: "POST",
    path: "/api/w/1/billing/portal",
    tool: { name: "open_billing_portal", args: { workspace: 1 } },
  },
  {
    group: "billing",
    endpoint: "freeSeat",
    method: "DELETE",
    path: "/api/w/1/billing/seats/ada",
    tool: { name: "free_seat", args: { workspace: 1, login: "ada" } },
  },
  {
    group: "webhooks",
    endpoint: "github",
    method: "POST",
    path: "/webhooks/github",
    body: json({ zen: "walk" }),
  },
  {
    group: "webhooks",
    endpoint: "stripe",
    method: "POST",
    path: "/webhooks/stripe",
    body: json({ type: "customer.subscription.updated", data: { object: { id: "sub_1" } } }),
  },
];

/** A walked request's rule's name. */
export const keyOf = (r: Route) =>
  `${r.group}.${r.endpoint}${r.variant === undefined ? "" : `/${r.variant}`}`;

/** Each endpoint of `GROUPS` in `RoutesApi`, as `group.endpoint`. */
export const endpointsOfGroups = (): ReadonlyArray<string> =>
  GROUPS.flatMap((g) =>
    Object.values(
      ((RoutesApi.groups as unknown as Record<string, HttpApiGroup.Top>)[g]?.endpoints ??
        {}) as Record<string, HttpApiEndpoint.Top>,
    ).map((e) => `${g}.${e.identifier}`),
  );

/** The tools of `GROUPS`, by name. */
export const toolsOfGroups = (): ReadonlyArray<string> =>
  ROUTES.flatMap((r) => (r.tool === undefined ? [] : [r.tool.name]));
