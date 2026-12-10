// The caller walk: every route of these groups, as every kind of caller, each request on a fresh
// world, against the status the Rust's rule for that route gives. Shared by the walk's own test
// and the fixtures' test, which shows the walk rejects a port that does nothing or ignores the
// caller.

import { deps } from "@mergeloop/auth";
import { RepoConfig, ReviewSettings } from "@mergeloop/core";
import { apiKeySecret, CHATGPT_DEVICE_LOGIN, Scope, Vault } from "@mergeloop/vault";
import { Settings, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { ask } from "../../auth/src/consent.ts";
import { type GROUPS, PRIVATE } from "../src/index.ts";
import {
  BROWSER,
  headersOf,
  KINDS,
  type Kind,
  keyOf,
  REQUEST,
  ROUTES,
  type Route,
  TOKENS,
} from "./routes.ts";
import { CURSOR_IN_PAGE, leaked, seedHistory } from "./seed.ts";
import {
  type Answer,
  type AppOptions,
  app,
  DEVICE,
  INSTANCE,
  req,
  session,
  setupSession,
  T0,
} from "./support.ts";

/** A route's rule: the status each kind of caller gets, and what else its answer must show. */
interface Rule {
  /** As `crates/web/src` states it, for the report. */
  readonly rust: string;
  readonly status: Readonly<Record<Kind, number>>;
  /** What the answer must also hold for `kind`; a reason when it does not. */
  readonly holds?: (kind: Kind, answer: Answer) => string | undefined;
}

const all = (status: number): Record<Kind, number> => ({
  none: status,
  setup: status,
  user: status,
  other: status,
  token: status,
});

/** `caller.workspace(id)` of a route that succeeds with `ok` for a user of the workspace. */
const workspaceRule = (ok: number): Rule => ({
  rust: "Caller, then caller.workspace(id): no session or a setup session 401, a token 403, a user of other workspaces 404",
  status: { none: 401, setup: 401, user: ok, other: 404, token: 403 },
  holds: (kind, a) => {
    if (kind === "user" && !a.text.startsWith("{")) return "a user of the workspace gets its view";
    if (kind === "token" && !a.text.includes("needs a MergeLoop sign-in"))
      return "a token is told to sign in";
    if (kind === "other" && a.text !== "no such workspace")
      return "another's user is told no such workspace";
    if ((kind === "none" || kind === "setup") && a.text !== "sign in first") return "sign in first";
    return undefined;
  },
});

/**
 * A route left 501 here, which still runs the checks the Rust's runs before it acts: the caller,
 * then `caller.repo(id, repo)`, a repo of the workspace the caller can read (a user of another
 * workspace 404, a token that reads the repo goes on); a write first `caller.workspace(id)`
 * too, so a token is 403. Past them, 501, never 2xx.
 */
const repoRule = (write: boolean): Rule => ({
  rust: write
    ? "Caller, caller.workspace(id), then caller.repo(id, repo); then 501 here"
    : "Caller, then caller.repo(id, repo); then 501 here",
  status: { none: 401, setup: 401, user: 501, other: 404, token: write ? 403 : 501 },
});

/** Whether the session view shows a signed-in user; `undefined` when it is no view. */
const signedIn = (a: Answer): boolean | undefined => {
  try {
    const user = (JSON.parse(a.text) as { user?: unknown }).user;
    return user === undefined ? undefined : user !== null;
  } catch {
    return undefined;
  }
};

/** The answer's JSON, or `undefined` when it is none. */
const jsonOf = (a: Answer): unknown => {
  try {
    return JSON.parse(a.text) as unknown;
  } catch {
    return undefined;
  }
};

/** `workspaceRule(200)`, the user's view also holding what `view` asks of it. */
const readRule = (
  rust: string,
  view: (json: unknown) => string | undefined,
  extra: Partial<Record<Kind, number>> = {},
): Rule => {
  const base = workspaceRule(200);
  return {
    rust,
    status: { ...base.status, ...extra },
    holds: (kind, a) => {
      const why = base.holds?.(kind, a);
      if (why !== undefined || a.status !== 200) return why;
      const json = jsonOf(a);
      try {
        return view(json);
      } catch {
        return `not the view: ${a.text.slice(0, 80)}`;
      }
    },
  };
};

type ExitsPage = { exits: Array<{ repo: string; id: number }>; next: number | null };

/** A page of the readable repo's exits, full, with the cursor to the next. */
const fullPage = (j: unknown) => {
  const p = j as ExitsPage;
  if (p.exits.length !== 50) return `a page of ${p.exits.length}, not 50`;
  if (p.exits.some((e) => e.repo !== "o/r")) return "an exit of a repo the user cannot read";
  if (p.next !== p.exits.at(-1)?.id) return `next ${p.next}, not the page's last id`;
  return undefined;
};

/** A page below the cursor whose every row passes `keep`, and which holds some. */
const filtered = (keep: (e: Record<string, unknown>) => boolean) => (j: unknown) => {
  const p = j as { exits: Array<Record<string, unknown>> };
  if (p.exits.length === 0) return "an empty second page";
  if (p.exits.some((e) => (e.id as number) >= CURSOR_IN_PAGE))
    return "a row at or above the cursor";
  return p.exits.every(keep) ? undefined : "a row the filter would drop";
};

const emptyPage = (j: unknown) =>
  JSON.stringify(j) === '{"exits":[],"next":null}' ? undefined : "another repo's exits";

/** As `caller.repo(id, repo)`: a user who reads it, or a token whose repo is the workspace's. */
const eventsRule = (ok: number): Rule => ({
  rust: "Caller, repo_name, then caller.repo(id, repo): a token that reads the repo goes on; then 501 here",
  status: { none: 401, setup: 401, user: ok, other: 404, token: ok },
});

/** A route not ported here: whatever it is called by, past the caller, 501 as before. */
const notPorted = (status: Readonly<Record<Kind, number>>): Rule => ({
  rust: "not in this slice: 501 past the middleware, as every unported route",
  status,
});

/** `caller.workspace(id)` then billing on, then Stripe: 501 here. */
const stripeRule = (rust: string): Rule => ({
  rust,
  status: { none: 401, setup: 401, user: 501, other: 404, token: 403 },
});

export const RULES: Readonly<Record<string, Rule>> = {
  "auth.session": {
    rust: "no Caller: the view of whatever session the request holds; a token or a setup session is no user",
    status: all(200),
    holds: (kind, a) => {
      const shown = signedIn(a);
      if (shown === undefined) return "no session view";
      return shown === (kind === "user" || kind === "other")
        ? undefined
        : "shows the user iff signed in";
    },
  },
  "auth.unlock": { rust: "no Caller: setup is done once the App exists, 409", status: all(409) },
  "auth.startManifest": {
    rust: "no Caller: a setup session only (401 without), then 409 once the App exists",
    status: { ...all(401), setup: 409 },
  },
  "auth.manifestCallback": {
    rust: "no Caller: back to the dashboard with the error",
    status: all(303),
  },
  "auth.installed": { rust: "no Caller: back to the dashboard", status: all(303) },
  "auth.login": { rust: "no Caller: to GitHub", status: all(303) },
  "auth.loginCallback": {
    rust: "no Caller: the browser's state cookie, else back with the error",
    status: all(303),
  },
  "auth.logout": { rust: "no Caller: ends whatever session the cookie holds", status: all(204) },
  "oauth.resource": { rust: "no Caller", status: all(200) },
  "oauth.resourceMcp": { rust: "no Caller", status: all(200) },
  "oauth.server": { rust: "no Caller", status: all(200) },
  "oauth.register": { rust: "no Caller: anyone registers a client", status: all(201) },
  "oauth.authorize": { rust: "no Caller: to the sign-in", status: all(303) },
  "oauth.token": { rust: "no Caller: the code is the credential", status: all(400) },
  "oauth.consent": {
    rust: "no Caller: the request, for the browser that signed in (its consent cookie); else 403",
    status: { ...all(403), user: 200 },
  },
  "oauth.answer": {
    rust: "no Caller: the request, for the browser that signed in, once; else 403",
    status: { ...all(403), user: 303 },
  },
  "settings.repoConfig": repoRule(false),
  "settings.proposeRepoConfig": repoRule(true),
  "settings.repoSkill": repoRule(false),
  "settings.updateRepoSkill": repoRule(true),
  "settings.updateRepo": repoRule(true),
  "settings.repoDefaults": workspaceRule(200),
  "settings.setRepoDefaults": workspaceRule(200),
  "settings.settings": workspaceRule(200),
  "settings.setApiKey": workspaceRule(200),
  "settings.setApiKey/refused": {
    ...workspaceRule(422),
    rust: "as set_api_key: the provider refuses the key, 422, and nothing is stored",
    holds: undefined,
  },
  "settings.deleteApiKey": workspaceRule(200),
  "settings.startChatgptLogin": workspaceRule(200),
  "settings.deleteChatgptLogin": workspaceRule(200),
  "settings.pollChatgptLogin": workspaceRule(200),
  "reviewSettings.reviewSettings": workspaceRule(200),
  "reviewSettings.setReviewSettings": workspaceRule(200),
  "queue.lanes": notPorted({ none: 401, setup: 401, user: 501, other: 501, token: 501 }),
  "queue.openPulls": notPorted({ none: 401, setup: 401, user: 501, other: 501, token: 501 }),
  "queue.events": eventsRule(501),
  "queue.events/otherRepo": eventsRule(404),
  "queue.events/unread": {
    ...eventsRule(404),
    // A token reads `o/secret` on GitHub, so it goes on: as the Rust's, to its events.
    status: { none: 401, setup: 401, user: 404, other: 404, token: 404 },
  },
  "queue.history": readRule(
    "Caller, caller.workspace_repos(id): a user's, of the repos they read",
    fullPage,
  ),
  "queue.history/otherRepo": readRule(
    "as history: another installation's repo is no repo here",
    emptyPage,
  ),
  "queue.history/unread": readRule("as history: a repo the user cannot read is none", emptyPage),
  "queue.history/cursor": readRule(
    "as history: a cursor is a position, so another workspace's pages this one's",
    fullPage,
  ),
  "queue.history/cursor+outcome": readRule(
    "as history: a second page keeps the filter",
    filtered((e) => e.outcome === "ejected"),
  ),
  "queue.history/cursor+author": readRule(
    "as history: a second page keeps the filter",
    filtered((e) => (e.author as { login: string } | null)?.login === "bob"),
  ),
  "queue.history/cursor+repo": readRule(
    "as history: a second page keeps the filter, another installation's repo none",
    emptyPage,
  ),
  "queue.historyStats": readRule("as history", (j) => {
    const v = j as { current: Array<{ repo: string | null; merged: number }> };
    const repos = v.current.map((c) => c.repo);
    return JSON.stringify(repos) === '["o/r",null]' ? undefined : `repos ${JSON.stringify(repos)}`;
  }),
  "queue.historyStats/otherRepo": readRule("as history", (j) => {
    const v = j as { developers: Array<unknown>; steps: Array<unknown>; llms: Array<unknown> };
    return v.developers.length + v.steps.length + v.llms.length === 0
      ? undefined
      : "another installation's repo's numbers";
  }),
  "reviewStats.reviewStats": readRule("as history", (j) =>
    (j as { prs: number }).prs === 3 ? undefined : `prs ${(j as { prs: number }).prs}, not 3`,
  ),
  "reviewStats.reviewStats/otherRepo": readRule("as history", (j) =>
    (j as { prs: number }).prs === 0 ? undefined : "another installation's reviews",
  ),
  "billing.billing": readRule("Caller, caller.workspace(id), then the plan", (j) => {
    const v = j as { access: string; seats: Array<string>; manageable: boolean };
    return JSON.stringify([v.access, v.seats, v.manageable]) === '["ended",["ada","bob"],true]'
      ? undefined
      : `the plan ${JSON.stringify(v)}`;
  }),
  "billing.checkout": stripeRule("caller.workspace(id), billing on, the account, then Stripe"),
  "billing.portal": stripeRule("caller.workspace(id), billing on, a customer, then Stripe"),
  "billing.freeSeat": readRule("caller.workspace(id), billing on, then the seat", (j) =>
    JSON.stringify((j as { seats: Array<string> }).seats) === '["bob"]'
      ? undefined
      : "not ada's seat freed",
  ),
  "webhooks.github": notPorted(all(501)),
  "webhooks.stripe": {
    rust: "no Caller: billing on, then Stripe's signature: 501 here",
    status: all(501),
  },
};

/**
 * The state every walked request meets: three sessions; an MCP client's sign-in waiting for the
 * user's yes, in the user's browser; a ChatGPT sign-in under way. Returns the consent request.
 */
export const seed = Effect.gen(function* () {
  yield* session(TOKENS.user);
  yield* session(TOKENS.other, { installations: [2] });
  yield* setupSession(TOKENS.setup);
  yield* session(TOKENS.mcp);
  const asked = yield* ask(
    yield* deps,
    { cookie: `mp_consent=${BROWSER}` },
    {
      redirectUri: "http://127.0.0.1:9/cb",
      state: Option.some("s"),
      challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      name: Option.some("Walk"),
      userCode: Option.none(),
    },
    Redacted.make(TOKENS.mcp),
    "ada",
    T0,
  );
  // Workspaces 1 and 2 hold the same: a request on 1 must leave 2 as it was.
  const vault = yield* Vault;
  const settings = yield* Settings;
  const workspaces = yield* Workspaces;
  yield* workspaces.saveWorkspaces(
    [1, 2].map((id) => ({
      installationId: id,
      account: `org${id}`,
      accountType: "Organization",
      avatarUrl: "",
    })),
    T0,
  );
  for (const id of [1, 2]) {
    const scope = Scope.installation(id);
    yield* vault.setWithHint(
      scope,
      CHATGPT_DEVICE_LOGIN,
      Redacted.make(JSON.stringify(DEVICE)),
      DEVICE.user_code,
    );
    yield* vault.set(scope, apiKeySecret("openai"), `sk-seeded-openai-${id}`);
    yield* settings.set(id, "repo_defaults", RepoConfig.workspaceFromSettings(INSTANCE), T0);
    yield* settings.set(id, "review", ReviewSettings.DEFAULT_SETTINGS, T0);
  }
  yield* seedHistory;
  return new URL(asked.page, "http://x").searchParams.get("request") ?? "";
});

/** The other workspace, which every walked request names where no workspace belongs. */
export const OTHER_WORKSPACE = 2;

/** The names a handler might take a workspace from, wrongly, if it read the body or query. */
const STRAY = ["id", "workspace", "workspace_id", "installation_id"] as const;

/** Each of `STRAY` the route does not itself read, naming the other workspace. */
const strayOf = (own: ReadonlyArray<string>) =>
  STRAY.filter((k) => !own.includes(k)).map((k) => [k, String(OTHER_WORKSPACE)] as const);

/** `path`, its query carrying the stray ids too. */
const withStrayQuery = (path: string) => {
  const url = new URL(path, "http://x");
  for (const [k, v] of strayOf([...url.searchParams.keys()])) url.searchParams.append(k, v);
  return `${url.pathname}${url.search}`;
};

/** `body`, carrying the stray ids too: as JSON keys of an object, or as form fields. */
const withStrayBody = (type: string, text: string) => {
  if (type === "application/json") {
    const value = JSON.parse(text) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return text;
    return JSON.stringify({ ...Object.fromEntries(strayOf(Object.keys(value))), ...value });
  }
  const form = new URLSearchParams(text);
  for (const [k, v] of strayOf([...form.keys()])) form.append(k, v);
  return form.toString();
};

/** The HTTP request of `route` as `kind`, every body and query carrying the stray ids. */
export const httpRequest = (
  route: Route,
  kind: Kind,
  request: string,
  headers: Record<string, string> = {},
) =>
  req(route.method, withStrayQuery(route.path.replace(REQUEST, request)), {
    headers: {
      ...headersOf(kind),
      ...headers,
      ...(route.body === undefined ? {} : { "content-type": route.body.type }),
    },
    ...(route.body === undefined
      ? {}
      : { body: withStrayBody(route.body.type, route.body.text.replace(REQUEST, request)) }),
  });

export type Ports = Partial<Record<(typeof GROUPS)[number], Layer.Layer<never, never, never>>>;

/** One walked request: what it got, and the database before and after it. */
export interface Step {
  readonly route: Route;
  readonly kind: Kind;
  readonly answer: Answer;
  readonly before: Snapshot;
  readonly after: Snapshot;
}

/** Every row of every table, each as text, sorted: what a request may have changed. */
export type Snapshot = Readonly<Record<string, ReadonlyArray<string>>>;

const asText = (row: Record<string, unknown>) =>
  JSON.stringify(row, (_, v) =>
    v instanceof Uint8Array ? `bytes:${Buffer.from(v).toString("hex")}` : v,
  );

export const snapshot = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ name: string }>`SELECT name FROM sqlite_master
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'migrations' ORDER BY name`;
  const out: Record<string, ReadonlyArray<string>> = {};
  for (const { name } of tables) {
    const rows = yield* sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${name}"`);
    out[name] = rows.map(asText).sort();
  }
  return out;
});

/** The rows of a snapshot that are workspace `id`'s: by installation, or by the secret's scope. */
export const rowsOf = (snap: Snapshot, id: number): Snapshot =>
  Object.fromEntries(
    Object.entries(snap).map(([table, rows]) => [
      table,
      rows.filter((r) => {
        const row = JSON.parse(r) as { installation_id?: unknown; scope?: unknown };
        return row.installation_id === id || row.scope === `installation:${id}`;
      }),
    ]),
  );

/** Sends every route as every kind, each on a fresh world, over `ports`. */
export const walk = (ports: Ports = {}) => Effect.map(walkIn({ ports }), (w) => w.steps);

/**
 * As `walk`, in a world `options` set up, each request after `seed` and then `more`: what every
 * request got, and every line logged meanwhile.
 */
export const walkIn = (
  options: AppOptions,
  // biome-ignore lint/suspicious/noExplicitAny: whatever the world provides.
  more: Effect.Effect<void, unknown, any> = Effect.void,
) =>
  Effect.gen(function* () {
    const steps: Array<Step> = [];
    const logs: Array<string> = [];
    for (const route of ROUTES) {
      for (const kind of KINDS) {
        const a = app(options);
        const step = yield* a.run(
          Effect.gen(function* () {
            const request = yield* seed;
            yield* more;
            const before = yield* snapshot;
            const answer = yield* a.fetch(httpRequest(route, kind, request));
            return { answer, before, after: yield* snapshot };
          }),
        );
        steps.push({ route, kind, ...step });
        logs.push(...a.logs);
      }
    }
    return { steps, logs };
  });

/** The tables whose rows differ between two snapshots. */
const changed = (a: Snapshot, b: Snapshot) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (t) => JSON.stringify(a[t] ?? []) !== JSON.stringify(b[t] ?? []),
  );

/**
 * Every way the walk's requests break their routes' rules: an answer's status or text; a
 * refused request that changed a row; any request that changed the other workspace's rows.
 */
export const breaches = (steps: ReadonlyArray<Step>): Array<string> =>
  steps.flatMap(({ route, kind, answer, before, after }) => {
    const key = keyOf(route);
    const rule = RULES[key];
    if (rule === undefined) return [`${key}: no rule`];
    const out: Array<string> = [];
    if (answer.status >= 400) {
      const tables = changed(before, after);
      if (tables.length > 0) {
        out.push(`${key} as ${kind}: refused ${answer.status}, yet changed ${tables.join(", ")}`);
      }
    }
    if (
      PRIVATE.some((p) => route.path.startsWith(p)) &&
      answer.headers["cache-control"] !== "no-store"
    ) {
      out.push(
        `${key} as ${kind}: cacheable (${answer.headers["cache-control"] ?? "no Cache-Control"})`,
      );
    }
    // A refusal may echo what the request named, as `No repo o2/…`: only what it did not is a leak.
    const asked = `${route.path} ${route.body?.text ?? ""}`;
    const seen = leaked(answer.text).filter((m) => !leaked(asked).includes(m));
    if (seen.length > 0) out.push(`${key} as ${kind}: holds ${seen.join(", ")}`);
    const others = changed(rowsOf(before, OTHER_WORKSPACE), rowsOf(after, OTHER_WORKSPACE));
    if (others.length > 0) {
      out.push(`${key} as ${kind}: changed the other workspace's ${others.join(", ")}`);
    }
    if (answer.status !== rule.status[kind]) {
      out.push(`${key} as ${kind}: ${answer.status}, the Rust's rule says ${rule.status[kind]}`);
    } else {
      const why = rule.holds?.(kind, answer);
      if (why !== undefined) out.push(`${key} as ${kind}: ${why}`);
    }
    return out;
  });
