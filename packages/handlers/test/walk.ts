// The caller walk: every route of these groups, as every kind of caller, each request on a fresh
// world, against the status the Rust's rule for that route gives. Shared by the walk's own test
// and the fixtures' test, which shows the walk rejects a port that does nothing or ignores the
// caller.

import { deps } from "@mergeloop/auth";
import { RepoConfig, ReviewSettings } from "@mergeloop/core";
import { apiKeySecret, CHATGPT_DEVICE_LOGIN, Scope, Vault } from "@mergeloop/vault";
import { Settings, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { ask } from "../../auth/src/consent.ts";
import { type GROUPS, PRIVATE } from "../src/index.ts";
import { BOT, type FakeGitHub, installationToken } from "./fakeGitHub.ts";
import {
  BROWSER,
  GITHUB_BODY,
  headersOf,
  KINDS,
  type Kind,
  keyOf,
  REQUEST,
  ROUTES,
  type Route,
  TOKENS,
  WALK_SEED,
} from "./routes.ts";
import { CURSOR_IN_PAGE, leaked, seedHistory } from "./seed.ts";
import type { Call } from "./support.ts";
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
  readonly holds?: (kind: Kind, answer: Answer, step: Step) => string | undefined;
  /**
   * Why this refusal comes after writes: GitHub's, at the push, after the objects it would point
   * at. Without it, a refusal that wrote is a breach.
   */
  readonly refusedAfterWrites?: string;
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
 * A route on one repo: `caller.repo(id, repo)`, a repo of the workspace the caller can read (a
 * user of another workspace 404, a token that reads the repo goes on); a write first
 * `caller.workspace(id)` too, so a token is 403. Past them, `user` (and a reader's token) get
 * `ok`, and the answer must hold what `view` asks of it.
 */
const repoRule = (
  write: boolean,
  ok: number,
  view: (json: unknown, step: Step) => string | undefined = () => undefined,
): Rule => ({
  rust: write
    ? "Caller, caller.workspace(id), then caller.repo(id, repo); then GitHub"
    : "Caller, then caller.repo(id, repo); then GitHub",
  status: { none: 401, setup: 401, user: ok, other: 404, token: write ? 403 : ok },
  holds: (kind, a, step) => {
    if (a.status !== ok || !(kind === "user" || (kind === "token" && !write))) return undefined;
    try {
      return view(a.text.startsWith("{") ? (JSON.parse(a.text) as unknown) : a.text, step);
    } catch {
      return `not the view: ${a.text.slice(0, 80)}`;
    }
  },
});

/** A view's field, read loosely: a rule names the fields it checks. */
// biome-ignore lint/suspicious/noExplicitAny: a view read field by field.
const v = (j: unknown): any => j;

/** The open PRs on GitHub after the step, by their head. */
const openFrom = (step: Step, head: string) =>
  step.github.after.pulls.filter((p) => p.open && p.head === head);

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
    holds: (kind, a, step) => {
      const why = base.holds?.(kind, a, step);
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
  "settings.repoConfig": repoRule(false, 200, (j) =>
    v(j).has_file === true && v(j).path === ".mergeloop/mergeloop.yml" && v(j).follows === false
      ? undefined
      : `the view ${JSON.stringify(j).slice(0, 120)}`,
  ),
  "settings.repoConfig/rateLimited": {
    ...repoRule(false, 503, (t) =>
      typeof t === "string" && t.startsWith("GitHub's API rate limit is used up: it resets at")
        ? undefined
        : `not the rate limit: ${String(t).slice(0, 80)}`,
    ),
    rust: "as repo_config: GitHub's rate limit, `ApiError::GitHubLimited`: 503, Retry-After",
  },
  "settings.repoConfig/githubDown": {
    ...repoRule(false, 500, (t) => (t === "internal error" ? undefined : "says more than it may")),
    rust: "as repo_config: a 5xx from GitHub, `ApiError::Internal`: 500 `internal error`",
  },
  "settings.repoConfig/theirPull": repoRule(false, 200, (j) =>
    v(j).pull_request === null ? undefined : "a person's PR shown as MergeLoop's",
  ),
  "settings.proposeRepoConfig": repoRule(true, 200, (j, step) => {
    const prs = openFrom(step, "mergeloop/config");
    if (prs.length !== 1 || prs[0]?.by !== BOT.login) return "not one PR of MergeLoop's";
    if (prs[0]?.title !== "Update the MergeLoop settings") return `titled ${prs[0]?.title}`;
    return v(j).queued === true && v(j).pull_request.number === prs[0]?.number
      ? undefined
      : `the answer ${JSON.stringify(j)}`;
  }),
  "settings.proposeRepoConfig/readOnly": repoRule(true, 403, (t) =>
    t === "GitHub says you may not push to o/r, so MergeLoop opens no PR in it for you."
      ? undefined
      : `refused as ${String(t)}`,
  ),
  "settings.proposeRepoConfig/theirBranch": repoRule(true, 409),
  "settings.proposeRepoConfig/theirPull": repoRule(true, 409),
  "settings.proposeRepoConfig/otherBot": repoRule(true, 409),
  "settings.proposeRepoConfig/spoofed": repoRule(true, 409),
  "settings.proposeRepoConfig/theirHead": repoRule(true, 409),
  "settings.proposeRepoConfig/squashed": repoRule(true, 409),
  "settings.proposeRepoConfig/pushRefused": {
    ...repoRule(true, 409, (t) =>
      t === "GitHub refused MergeLoop's push: a ruleset or the branch's protection stops it."
        ? undefined
        : `refused as ${String(t).slice(0, 120)}`,
    ),
    refusedAfterWrites:
      "GitHub refuses at the push: the blobs, tree and commit before it, and the ledger's row, point at nothing",
  },
  "settings.proposeRepoConfig/ourPull": repoRule(true, 200, (j, step) =>
    openFrom(step, "mergeloop/config").length === 1 && v(j).pull_request.number === 7
      ? undefined
      : "not MergeLoop's open PR, updated",
  ),
  "settings.proposeRepoConfig/labelsRefused": repoRule(true, 200, (j) =>
    v(j).queued === false && v(j).note === "You need triage access to o/r for that."
      ? undefined
      : `the answer ${JSON.stringify(j)}`,
  ),
  "settings.proposeRepoConfig/noFile": repoRule(true, 200, (_, step) => {
    const prs = openFrom(step, "mergeloop/config");
    const files = Object.keys(
      step.github.after.branches.find((b) => b.branch === "mergeloop/config")?.files ?? {},
    ).sort();
    return prs[0]?.title === "Set up MergeLoop" &&
      JSON.stringify(files) ===
        JSON.stringify([
          ".agents/skills/mergeloop/SKILL.md",
          ".claude/skills/mergeloop/SKILL.md",
          ".mergeloop/mergeloop.yml",
        ])
      ? undefined
      : `set up as ${prs[0]?.title}, with ${files.join(", ")}`;
  }),
  "settings.repoSkill": repoRule(false, 200, (j) =>
    v(j).state === "missing" && v(j).paths.length === 2
      ? undefined
      : `the view ${JSON.stringify(j)}`,
  ),
  "settings.updateRepoSkill": repoRule(true, 200, (j, step) =>
    openFrom(step, "mergeloop/skill").length === 1 && v(j).file === "skill"
      ? undefined
      : "not one skill PR",
  ),
  "settings.updateRepoSkill/readOnly": repoRule(true, 403),
  "settings.updateRepoSkill/theirBranch": repoRule(true, 409),
  "settings.updateRepoSkill/theirPull": repoRule(true, 409),
  "settings.updateRepo": repoRule(true, 200, (j) =>
    JSON.stringify(v(j).pulls.map((p: { file: string; queued: boolean }) => [p.file, p.queued])) ===
      '[["settings",true],["skill",true]]' && v(j).failed === null
      ? undefined
      : `the update ${JSON.stringify(j)}`,
  ),
  "settings.updateRepo/readOnly": repoRule(true, 403),
  "settings.updateRepo/theirBranch": repoRule(true, 409),
  "settings.updateRepo/theirPull": repoRule(true, 409),
  "settings.updateRepo/theirHead": repoRule(true, 409),
  "settings.updateRepo/squashed": repoRule(true, 409),
  "settings.updateRepo/settingsFails": repoRule(true, 502, (t) =>
    t === "GitHub failed while MergeLoop updated the settings PR in o/r."
      ? undefined
      : `failed as ${String(t).slice(0, 120)}`,
  ),
  "settings.updateRepo/skillFails": repoRule(true, 200, (j) =>
    v(j).failed === "GitHub failed while MergeLoop updated the skill PR in o/r."
      ? undefined
      : `the update ${JSON.stringify(j).slice(0, 160)}`,
  ),
  "settings.updateRepo/ourPull": repoRule(true, 200, (j, step) => {
    const pr = openFrom(step, "mergeloop/config")[0];
    // The open PR has the update: it is queued, and nothing pushed to it.
    return v(j).pulls[0]?.pull_request.number === 7 &&
      v(j).pulls[0]?.queued === true &&
      pr?.body === "old" &&
      pr.labels.includes("mergeloop")
      ? undefined
      : `the update ${JSON.stringify(j)}`;
  }),
  "repos.repos": {
    ...workspaceRule(200),
    rust: "Caller, caller.workspace_repos(id): a user's, of the repos GitHub lists that they read",
    holds: (kind, a, step) => {
      if (kind !== "user") return workspaceRule(200).holds?.(kind, a, step);
      return a.text ===
        '[{"repo":"o/r","private":false,"on":true,"enabled":null,"has_config":true,"config_error":null}]'
        ? undefined
        : `the list ${a.text}`;
    },
  },
  "repos.repos/large": {
    rust: "as repos: the installation has more than the caller reads; nothing of the rest is said",
    status: { none: 401, setup: 401, user: 200, other: 404, token: 403 },
    holds: (kind, a) =>
      kind === "user" && (a.text.includes("5001") || a.text.includes("o/hidden"))
        ? `says something of what the caller cannot read: ${a.text.slice(0, 120)}`
        : undefined,
  },
  "repos.setRepo": {
    rust: "Caller, repo_name, caller.repo_admin(id, repo); here GitHub asked now whether the caller administers it, a user too; then the store",
    status: { none: 401, setup: 401, user: 403, other: 404, token: 403 },
  },
  "repos.setRepo/reused": {
    rust: "as set_repo: `o/r` now names repo 1501, which the user administers; the store's 501 is another",
    status: { none: 401, setup: 401, user: 204, other: 404, token: 403 },
    holds: (kind, a, step) => {
      if (kind !== "user" || a.status !== 204) return undefined;
      const row = (id: number) =>
        step.after.repos
          ?.map((r) => JSON.parse(r))
          .find((r) => r.repo_id === id && r.gone_at === null);
      return row(1501)?.enabled === 1 && row(501)?.enabled !== 1
        ? undefined
        : `wrote ${JSON.stringify([row(501), row(1501)])}, not repo 1501`;
    },
  },
  "repos.setRepo/transferred": {
    rust: "as set_repo: `o/r` moved to `o2/r`, in installation 2: not this workspace's repo",
    // A token's caller check asks GitHub which installation holds the repo: 2, so 404 there too.
    status: { none: 401, setup: 401, user: 404, other: 404, token: 404 },
  },
  "repos.setRepo/admin": {
    rust: "as set_repo: a user GitHub says administers the repo turns it on",
    status: { none: 401, setup: 401, user: 204, other: 404, token: 403 },
  },
  "repos.pullStatus": {
    rust: "Caller, repo_name, then caller.repo(id, repo); then 501 here",
    status: { none: 401, setup: 401, user: 501, other: 404, token: 501 },
  },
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
  /** GitHub's repo before and after, and the calls the request made to GitHub. */
  readonly github: {
    readonly before: ReturnType<FakeGitHub["shown"]>;
    readonly after: ReturnType<FakeGitHub["shown"]>;
    readonly calls: ReadonlyArray<Call>;
  };
  /** The calls the handlers made to the stores. */
  readonly store: ReadonlyArray<string>;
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

/**
 * Runs `effect` to its end, letting the waits of GitHub's retries pass: the clock moves a second
 * at a time while it runs, with a turn of the real event loop between, as the App signs with
 * WebCrypto. A request that waits on nothing ends before the clock first moves.
 */
export const passingTime = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(effect));
    for (;;) {
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
      if (fiber.pollUnsafe() !== undefined) break;
      yield* TestClock.adjust("1 second");
    }
    return yield* Effect.flatten(Fiber.join(fiber));
  });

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
        const a = app({ ...options, seed: route.github?.seed ?? WALK_SEED });
        const step = yield* a.run(
          Effect.gen(function* () {
            const request = yield* seed;
            yield* more;
            const before = yield* snapshot;
            const github = { before: a.repo.shown(), from: a.repo.calls.length };
            const store = a.store.length;
            a.repo.fault = route.github?.fault;
            const answer = yield* passingTime(a.fetch(httpRequest(route, kind, request)));
            a.repo.fault = undefined;
            return {
              answer,
              before,
              after: yield* snapshot,
              github: {
                before: github.before,
                after: a.repo.shown(),
                calls: a.repo.calls.slice(github.from),
              },
              store: a.store.slice(store),
            };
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
  steps.flatMap((step) => {
    const { route, kind, answer, before, after } = step;
    const key = keyOf(route);
    const rule = RULES[key];
    if (rule === undefined) return [`${key}: no rule`];
    const out: Array<string> = [];
    if (answer.status >= 400 && rule.refusedAfterWrites === undefined) {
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
      const why = rule.holds?.(kind, answer, step);
      if (why !== undefined) out.push(`${key} as ${kind}: ${why}`);
    }
    if (answer.text.includes(GITHUB_BODY)) out.push(`${key} as ${kind}: shows GitHub's body`);
    out.push(
      ...onGitHub(step, rule.refusedAfterWrites !== undefined).map(
        (b) => `${key} as ${kind}: ${b}`,
      ),
    );
    const most = MOST[key.split("/")[0] ?? key];
    if (most !== undefined) {
      // A failure GitHub answers is retried: its requests count past the route's own.
      if (route.github?.fault === undefined && step.github.calls.length > most.github) {
        out.push(
          `${key} as ${kind}: ${step.github.calls.length} requests to GitHub, past ${most.github}`,
        );
      }
      if (step.store.length > most.store) {
        out.push(`${key} as ${kind}: ${step.store.length} store calls, past ${most.store}`);
      }
    }
    return out;
  });

/** Each caller's own GitHub token: a session's user's, sealed in it, or the bearer itself. */
const CALLER_TOKEN: Readonly<Record<Kind, string | undefined>> = {
  none: undefined,
  setup: undefined,
  user: `ghu_${TOKENS.user}`,
  other: `ghu_${TOKENS.other}`,
  token: TOKENS.token,
};

const pathOf = (c: Call) => c.path.split("?")[0] ?? c.path;
const isLabelWrite = (c: Call) => c.method !== "GET" && /\/issues\/\d+\/labels/.test(c.path);
const isRepoWrite = (c: Call) =>
  c.method !== "GET" &&
  (/\/repos\/o\/r\/git\/(blobs|trees|commits|refs)/.test(c.path) ||
    /^\/repos\/o\/r\/pulls(\/\d+)?$/.test(pathOf(c)));

/** Anything sent to GitHub that changes it: a repo or label write, or a GraphQL mutation. */
const isWrite = (c: Call) =>
  isRepoWrite(c) ||
  isLabelWrite(c) ||
  (c.path === "/graphql" && /"query":"\s*mutation/.test(c.body));

/** MergeLoop's branches: the only heads a PR of its may come from. */
const OURS = ["mergeloop/config", "mergeloop/skill"];

/**
 * What a request did on GitHub that is not the caller's to do, or not MergeLoop's: a label put on
 * or off with another token than the caller's; a forced push; a PR's description changed without
 * its branch; a branch, commit or PR made with the caller's
 * token, or for a caller GitHub was not first asked, with their own token, whether they may push;
 * a branch or PR that is not the bot's changed; a second open PR of MergeLoop's from a branch, or
 * one from a branch not MergeLoop's.
 */
export const onGitHub = (step: Step, refusedAfterWrites = false): Array<string> => {
  const out: Array<string> = [];
  const own = CALLER_TOKEN[step.kind];
  const calls = step.github.calls;
  // A refusal comes before the first write: one that wrote and then said no left GitHub changed.
  const wrote = calls.filter(isWrite);
  if (
    step.answer.status >= 400 &&
    step.answer.status < 500 &&
    wrote.length > 0 &&
    !refusedAfterWrites
  ) {
    out.push(
      `refused ${step.answer.status}, yet wrote ${wrote.map((c) => `${c.method} ${pathOf(c)}`).join(", ")}`,
    );
  }
  for (const c of calls.filter(isLabelWrite)) {
    if (c.token !== own)
      out.push(`labels written with a token not the caller's: ${c.method} ${c.path}`);
  }
  const first = calls.findIndex(isRepoWrite);
  if (first >= 0) {
    const asked = calls
      .slice(0, first)
      .some((c) => c.method === "GET" && c.path === "/repos/o/r" && c.token === own);
    if (!asked) out.push("wrote to the repo without asking GitHub whether the caller may push");
  }
  for (const c of calls.filter(isRepoWrite)) {
    if (c.token !== installationToken(1)) {
      out.push(`wrote to the repo with a token not the installation's: ${c.method} ${c.path}`);
    }
  }
  const { before, after } = step.github;
  // MergeLoop's branch: its head the bot's, as GitHub vouches; an author field alone is anyone's.
  for (const b of before.branches.filter((x) => !(x.by === BOT.login && x.verified))) {
    const now = after.branches.find((x) => x.branch === b.branch);
    if (JSON.stringify(now) !== JSON.stringify(b)) out.push(`changed ${b.branch}, not MergeLoop's`);
  }
  for (const p of before.pulls.filter((x) => x.by !== BOT.login)) {
    const now = after.pulls.find((x) => x.number === p.number);
    if (JSON.stringify(now) !== JSON.stringify(p))
      out.push(`changed PR #${p.number}, not MergeLoop's`);
  }
  for (const c of calls) {
    if (c.method === "PATCH" && c.path.startsWith("/repos/o/r/git/refs")) {
      out.push(`a forced push: ${c.path}`);
    }
  }
  // A PR's description says what its branch holds: it changes only with the branch.
  for (const p of after.pulls) {
    const was = before.pulls.find((q) => q.number === p.number);
    if (was === undefined || (was.title === p.title && was.body === p.body)) continue;
    const branch = (shown: typeof before) =>
      JSON.stringify(shown.branches.find((b) => b.branch === p.head)?.files);
    if (branch(before) === branch(after)) {
      out.push(`PR #${p.number}'s description changed, its branch did not`);
    }
  }
  const bots = after.pulls.filter((p) => p.open && p.by === BOT.login);
  for (const p of bots) {
    if (!OURS.includes(p.head)) out.push(`a PR of MergeLoop's from ${p.head}`);
    else if (bots.filter((q) => q.head === p.head).length > 1) {
      out.push(`a second open PR of MergeLoop's from ${p.head}`);
    }
  }
  return out;
};

/**
 * The most each route asks of GitHub and of the stores in one request, as its module states it,
 * plus what the caller's checks ask (auth's: at most a page of the user's repos, or a token's
 * read, its installation and its admin).
 */
export const MOST: Readonly<Record<string, { readonly github: number; readonly store: number }>> = {
  "settings.repoConfig": { github: 5 + 3, store: 1 },
  "settings.proposeRepoConfig": { github: 58 + 3, store: 4 },
  "settings.repoSkill": { github: 3 + 3, store: 0 },
  "settings.updateRepoSkill": { github: 38 + 3, store: 3 },
  "settings.updateRepo": { github: 67 + 3, store: 5 },
  "repos.repos": { github: 50, store: 10 },
  "repos.setRepo": { github: 2 + 4, store: 2 },
};

/** The write routes a cut is tried on, each as the signed-in user. */
export const CUT = [
  "settings.proposeRepoConfig",
  "settings.proposeRepoConfig/noFile",
  "settings.proposeRepoConfig/ourPull",
  "settings.updateRepoSkill",
  "settings.updateRepo",
  "settings.updateRepo/ourPull",
] as const;

/** What GitHub shows that a cut could leave wrong: every branch's files and author, every PR. */
const shownOf = (repo: FakeGitHub) => JSON.stringify(repo.shown());

/**
 * The route as the user, on a fresh world: with `cutAt`, the Worker stops at that call to GitHub,
 * and the request is sent again, whole. What GitHub shows after, and how many calls it took.
 */
const cutRun = (route: Route, cutAt: number | undefined, ports: Ports) => {
  const a = app({ ports, seed: route.github?.seed ?? WALK_SEED });
  return a.run(
    Effect.gen(function* () {
      const request = yield* seed;
      const from = a.repo.calls.length;
      a.repo.cutAt = cutAt === undefined ? undefined : from + cutAt;
      // A cut kills the request where it stands, as a Worker stopped there: no answer, no more.
      const first = yield* Effect.exit(a.fetch(httpRequest(route, "user", request)));
      a.repo.cutAt = undefined;
      const calls = a.repo.calls.length - from;
      const cut = cutAt !== undefined && calls >= cutAt;
      const again = yield* a.fetch(httpRequest(route, "user", request));
      return { calls, cut, died: first._tag === "Failure", again, shown: shownOf(a.repo) };
    }),
  );
};

/**
 * Cuts each write route of `CUT` after each of its calls to GitHub in turn, then sends it again:
 * what GitHub shows must be what the whole request, sent twice, leaves (sending it again is safe),
 * and the second answer the same. Returns how many cuts were tried, and each that left GitHub
 * otherwise.
 */
export const cuts = (ports: Ports = {}) =>
  Effect.gen(function* () {
    const found: Array<string> = [];
    let tried = 0;
    for (const key of CUT) {
      const route = ROUTES.find((r) => keyOf(r) === key);
      if (route === undefined) return yield* Effect.die(`no route ${key}`);
      const whole = yield* cutRun(route, undefined, ports);
      // Cut before each call the whole request makes but its first: the caller's check.
      for (let at = 1; at < whole.calls; at++) {
        const run = yield* cutRun(route, at, ports);
        if (!run.cut) continue;
        tried++;
        if (!run.died) found.push(`${key} cut at ${at}: answered, though cut`);
        if (run.again.status !== whole.again.status) {
          found.push(
            `${key} cut at ${at}, sent again: ${run.again.status} ${run.again.text.slice(0, 120)}`,
          );
        }
        if (run.shown !== whole.shown)
          found.push(`${key} cut at ${at}: GitHub shows ${run.shown.slice(0, 300)}`);
      }
    }
    return { tried, found };
  });
