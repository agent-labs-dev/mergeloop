// The caller walk: every route of these groups, as every kind of caller, each request on a fresh
// world, against the status the Rust's rule for that route gives. Shared by the walk's own test
// and the fixtures' test, which shows the walk rejects a port that does nothing or ignores the
// caller.

import { deps } from "@mergeloop/auth";
import { CHATGPT_DEVICE_LOGIN, Scope, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { ask } from "../../auth/src/consent.ts";
import type { GROUPS } from "../src/index.ts";
import {
  BROWSER,
  headersOf,
  KINDS,
  type Kind,
  REQUEST,
  ROUTES,
  type Route,
  TOKENS,
} from "./routes.ts";
import {
  type Answer,
  type AppOptions,
  app,
  DEVICE,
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

/** A route left 501 here: the middleware's refusals stand, and nothing past it answers 2xx. */
const notPorted = (rust: string): Rule => ({
  rust: `${rust} (the handler is 501 here: the middleware's part of the rule is what is walked)`,
  status: { none: 401, setup: 401, user: 501, other: 501, token: 501 },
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
  "settings.repoConfig": notPorted("Caller, then caller.repo(id, repo)"),
  "settings.proposeRepoConfig": notPorted("Caller, then caller.workspace via the user's sign-in"),
  "settings.repoSkill": notPorted("Caller, then caller.repo(id, repo)"),
  "settings.updateRepoSkill": notPorted("Caller, then the user's sign-in"),
  "settings.updateRepo": notPorted("Caller, then the user's sign-in"),
  "settings.repoDefaults": workspaceRule(200),
  "settings.setRepoDefaults": workspaceRule(200),
  "settings.settings": workspaceRule(200),
  "settings.setApiKey": workspaceRule(200),
  "settings.deleteApiKey": workspaceRule(200),
  "settings.startChatgptLogin": workspaceRule(200),
  "settings.deleteChatgptLogin": workspaceRule(200),
  "settings.pollChatgptLogin": workspaceRule(200),
  "reviewSettings.reviewSettings": workspaceRule(200),
  "reviewSettings.setReviewSettings": workspaceRule(200),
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
  const vault = yield* Vault;
  yield* vault.setWithHint(
    Scope.installation(1),
    CHATGPT_DEVICE_LOGIN,
    Redacted.make(JSON.stringify(DEVICE)),
    DEVICE.user_code,
  );
  return new URL(asked.page, "http://x").searchParams.get("request") ?? "";
});

/** The HTTP request of `route` as `kind`. */
export const httpRequest = (
  route: Route,
  kind: Kind,
  request: string,
  headers: Record<string, string> = {},
) =>
  req(route.method, route.path.replace(REQUEST, request), {
    headers: {
      ...headersOf(kind),
      ...headers,
      ...(route.body === undefined ? {} : { "content-type": route.body.type }),
    },
    ...(route.body === undefined ? {} : { body: route.body.text.replace(REQUEST, request) }),
  });

export type Ports = Partial<Record<(typeof GROUPS)[number], Layer.Layer<never, never, never>>>;

/** One walked request: what it got. */
export interface Step {
  readonly route: Route;
  readonly kind: Kind;
  readonly answer: Answer;
}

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
        const answer = yield* a.run(
          Effect.flatMap(seed, (request) =>
            Effect.andThen(more, a.fetch(httpRequest(route, kind, request))),
          ),
        );
        steps.push({ route, kind, answer });
        logs.push(...a.logs);
      }
    }
    return { steps, logs };
  });

/** Every way the walk's answers break their routes' rules. */
export const breaches = (steps: ReadonlyArray<Step>): Array<string> =>
  steps.flatMap(({ route, kind, answer }) => {
    const key = `${route.group}.${route.endpoint}`;
    const rule = RULES[key];
    if (rule === undefined) return [`${key}: no rule`];
    const out: Array<string> = [];
    if (answer.status !== rule.status[kind]) {
      out.push(`${key} as ${kind}: ${answer.status}, the Rust's rule says ${rule.status[kind]}`);
    } else {
      const why = rule.holds?.(kind, answer);
      if (why !== undefined) out.push(`${key} as ${kind}: ${why}`);
    }
    return out;
  });
