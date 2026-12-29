// Every route of this package's groups, as a request a walk sends, and every kind of caller.
// Derived from `RoutesApi`, so a route added to a group and left out here fails the walk.
import { RoutesApi } from "@mergeloop/api/routes";
import { RepoConfig } from "@mergeloop/core";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { GROUPS } from "../src/index.ts";
import { ADMIN, BOT, type Fault, READ, type RepoSeed } from "./fakeGitHub.ts";
import type { Mode, SignIn } from "./fakeProviders.ts";
import type { StripeCall, Fault as StripeFault } from "./fakeStripe.ts";
import { INSTANCE } from "./instance.ts";
import { CURSOR_IN_PAGE, REPOS, WS2_CURSOR } from "./seed.ts";

/** The key the walk's provider refuses. */
export const REFUSED_KEY = "sk-the-provider-refuses-this";

/** A key the provider refuses with a message that holds the key itself. */
export const ECHOED_KEY = "sk-ant-PLANTED0echoed0key0z9";

/** A key the walk's provider would take, sent while it is down. */
export const PROVIDER_KEY = "sk-ant-PLANTED0provider0down0key0y8";

/** The walk's instant, in Unix seconds: `T0` of auth's tests. */
const T0_SECS = Date.UTC(2026, 11, 8, 12) / 1000;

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
  /** The repo `o/r` on GitHub as the request finds it, and what GitHub fails it with. */
  readonly github?: { readonly seed?: RepoSeed; readonly fault?: Fault };
  /**
   * The model providers as the request finds them (`FakeProviders`), and workspace 1's ChatGPT
   * sign-in: the seed's, with `device`'s fields over it; with `signedIn`, a login of another
   * account stored before it.
   */
  readonly providers?: {
    readonly init?: ProviderInit;
    readonly device?: Readonly<Record<string, number>>;
    readonly signedIn?: boolean;
  };
  /**
   * Stripe, for this request: the faults it meets (`times` requests matching `when`), and how its
   * webhook body is signed: by Stripe's secret (`signed`), or not (`unsigned`).
   */
  readonly stripe?: {
    readonly faults?: ReadonlyArray<{
      readonly when: (c: StripeCall) => boolean;
      readonly fault: StripeFault;
      readonly times: number;
    }>;
    readonly sign?: "signed" | "unsigned";
  };
}

type ProviderInit = {
  readonly modes?: Record<string, Mode>;
  readonly exchange?: Mode;
  readonly signIn?: SignIn;
  readonly interval?: string;
};

/** A person's: theirs to keep. */
const ADA = { login: "ada", type: "User" } as const;

/** A config file in MergeLoop's older shape: an update rewrites it. */
export const OLD_CONFIG = "version: 1\nlabel: mergeloop\nbatch_size: 8\n";

/** What GitHub says of a failure, marked so a leak into an answer shows. */
export const GITHUB_BODY = "PLANTED0github0body0z9";

/** The repo as each walked request finds it, unless its route says otherwise. */
export const WALK_SEED: RepoSeed = { files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } } };

/** As `WALK_SEED`, with `more`. */
const seeded = (more: RepoSeed): RepoSeed => ({ ...WALK_SEED, ...more });

/** The caller who signed in reads the repo but may not push or label: `READ`. */
const READ_ONLY: RepoSeed = seeded({ rights: { ghu_PLANTED0user0session0token0a1: READ } });
/** A person's branch of MergeLoop's name, no PR from it. */
const theirBranch = (branch: string): RepoSeed =>
  seeded({ branches: { [branch]: { files: { "x.txt": { text: "theirs\n" } }, by: ADA } } });
/** A person's open PR #7, labeled to be queued. */
const PR_SEVEN: RepoSeed = seeded({
  pulls: [
    {
      number: 7,
      head: "feature",
      base: "main",
      title: "Seven",
      body: "",
      user: ADA,
      labels: ["mergeloop", "mergeloop:priority"],
    },
  ],
});

/** A person's PR from a branch of MergeLoop's name. */
const theirPull = (branch: string): RepoSeed => ({
  ...theirBranch(branch),
  pulls: [{ number: 7, head: branch, base: "main", title: "Mine", body: "mine", user: ADA }],
});
/** Another App's PR from MergeLoop's branch, its head MergeLoop's own commit. */
const otherBot = (branch: string): RepoSeed => {
  const renovate = { login: "renovate[bot]", type: "Bot" } as const;
  return seeded({
    branches: { [branch]: { files: { "r.txt": { text: "renovate\n" } }, by: BOT } },
    pulls: [
      { number: 7, head: branch, base: "main", title: "Renovate", body: "r", user: renovate },
    ],
  });
};
/** A branch whose head names the bot as its author, but which GitHub does not vouch for: pushed. */
const spoofed = (branch: string): RepoSeed =>
  seeded({
    branches: {
      [branch]: { files: { "mine.txt": { text: "a person's\n" } }, by: BOT, verified: false },
    },
  });
/** The config file as an update leaves it: only the skill is left to update. */
const CURRENT: RepoSeed = {
  files: { ".mergeloop/mergeloop.yml": { text: RepoConfig.toYaml(INSTANCE, INSTANCE) } },
};
/** The installation holds 5,001 repos; the caller reads one of them. */
const LARGE: RepoSeed = seeded({
  listing: [
    { id: 501, full_name: "o/r", private: false },
    ...Array.from({ length: 5000 }, (_, i) => ({
      id: 20_000 + i,
      full_name: `o/hidden${i}`,
      private: true,
      unread: true,
    })),
  ],
  total: 5001,
});
/** MergeLoop's own open PR, from its branch, which a proposal updates. */
const ourPull = (branch: string): RepoSeed =>
  seeded({
    branches: {
      [branch]: { files: { ".mergeloop/mergeloop.yml": { text: "version: 1\n" } }, by: BOT },
    },
    pulls: [
      { number: 7, head: branch, base: "main", title: "Set up MergeLoop", body: "old", user: BOT },
    ],
  });

/** MergeLoop's open PR, queued, its branch's head a person's commit: not MergeLoop's now. */
const theirHead = (branch: string): RepoSeed =>
  seeded({
    branches: {
      [branch]: { files: { ".mergeloop/mergeloop.yml": { text: "version: 1\n" } }, by: ADA },
    },
    pulls: [
      {
        number: 7,
        head: branch,
        base: "main",
        title: "Set up MergeLoop",
        body: "old",
        user: BOT,
        labels: ["mergeloop"],
      },
    ],
  });
/**
 * MergeLoop's open PR, its branch's head a commit GitHub vouches is the bot's that MergeLoop never
 * recorded pushing there: a squash-merge of another of its PRs, or its commit of another branch.
 */
const squashed = (branch: string): RepoSeed => {
  const seed = ourPull(branch);
  const head = seed.branches?.[branch];
  return head === undefined ? seed : { ...seed, branches: { [branch]: { ...head, made: false } } };
};

/** GitHub's rate limit, used up on the first GraphQL query, for an hour. */
const rateLimited: Fault = (call) =>
  call.path === "/graphql"
    ? [
        403,
        "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1796817600\r\n",
        `{"message":"API rate limit exceeded ${GITHUB_BODY}"}`,
      ]
    : undefined;
/** GitHub down: every GraphQL query 502, its body marked. */
const githubDown: Fault = (call) =>
  call.path === "/graphql" ? [502, "", `{"message":"${GITHUB_BODY}"}`] : undefined;
/** GitHub refuses the caller's labels: 403, its body marked. */
const labelsRefused: Fault = (call) =>
  call.path.includes("/labels") && call.method === "POST"
    ? [403, "", `{"message":"${GITHUB_BODY}"}`]
    : undefined;

/** GitHub fails a proposal's first write: 502, its body marked. */
const blobsFail: Fault = (call) =>
  call.method === "POST" && call.path.endsWith("/git/blobs")
    ? [502, "", `{"message":"${GITHUB_BODY}"}`]
    : undefined;
/** A ruleset refuses MergeLoop's branch: 422, GitHub's word marked. */
const pushRefused: Fault = (call) =>
  call.method === "POST" && call.path.endsWith("/git/refs")
    ? [422, "", `{"message":"Repository rule violations found ${GITHUB_BODY}"}`]
    : undefined;
const USER_TOKEN = `ghu_${TOKENS.user}`;
/** The repo `name` as the signed-in user reads it: `id`, named `fullName`, theirs to administer. */
const userReads =
  (name: string, id: number, fullName: string): Fault =>
  (call) =>
    call.method === "GET" && call.path === `/repos/${name}` && call.token === USER_TOKEN
      ? [200, "", JSON.stringify({ id, full_name: fullName, private: false, permissions: ADMIN })]
      : undefined;
/** `o/r`'s name reused: GitHub's `o/r` is now repo 1501, the store's 501 another. */
const reused = userReads("o/r", 1501, "o/r");
/** `o/r` transferred to `o2/r`, in installation 2: the old name redirects to it. */
const transferred: Fault = (call, writes) =>
  call.method === "GET" && /^\/repos\/(o|o2)\/r\/installation$/.test(call.path)
    ? [200, "", JSON.stringify({ id: 2 })]
    : userReads("o/r", 501, "o2/r")(call, writes);

/** A request that makes a checkout session. */
const CREATE = (c: StripeCall) => c.method === "POST" && c.path === "/v1/checkout/sessions";

/** Workspace 1's subscription as an event's payload has it: not as Stripe has it now. */
export const LYING_SUB = {
  id: "sub_1",
  status: "active",
  customer: "cus_forged",
  items: { data: [{ id: "si_forged", quantity: 99 }] },
  metadata: { installation_id: "1" },
};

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
  up_to_date_paths: [],
};

/** `propose_repo_config`'s request, which its variants share. */
const PROPOSE: Route = {
  group: "settings",
  endpoint: "proposeRepoConfig",
  method: "PUT",
  path: "/api/w/1/repos/o/r/config",
  body: json(REPO_SETTINGS),
  tool: {
    name: "propose_repo_config",
    args: { workspace: 1, repo: "o/r", settings: REPO_SETTINGS },
  },
};

/** The request each route is walked with. */
export const ROUTES: ReadonlyArray<Route> = [
  {
    group: "changelog",
    endpoint: "latest",
    method: "GET",
    path: "/api/changelog",
    tool: { name: "get_changelog", args: {} },
  },
  {
    group: "v1",
    endpoint: "pull",
    method: "GET",
    path: `/api/v1/repos/${REPOS.readable.name}/pulls/1`,
  },
  {
    group: "v1",
    endpoint: "pulls",
    method: "GET",
    path: `/api/v1/repos/${REPOS.readable.name}/pulls?numbers=1,2`,
  },
  {
    group: "v1",
    endpoint: "pull",
    variant: "unread",
    method: "GET",
    path: `/api/v1/repos/${REPOS.unread.name}/pulls/1`,
  },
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
    ...({
      group: "settings",
      endpoint: "repoConfig",
      method: "GET",
      path: "/api/w/1/repos/o/r/config",
      tool: { name: "get_repo_config", args: { workspace: 1, repo: "o/r" } },
    } as Route),
    variant: "rateLimited",
    github: { seed: WALK_SEED, fault: rateLimited },
  },
  {
    ...({
      group: "settings",
      endpoint: "repoConfig",
      method: "GET",
      path: "/api/w/1/repos/o/r/config",
      tool: { name: "get_repo_config", args: { workspace: 1, repo: "o/r" } },
    } as Route),
    variant: "githubDown",
    github: { seed: WALK_SEED, fault: githubDown },
  },
  {
    ...({
      group: "settings",
      endpoint: "repoConfig",
      method: "GET",
      path: "/api/w/1/repos/o/r/config",
      tool: { name: "get_repo_config", args: { workspace: 1, repo: "o/r" } },
    } as Route),
    variant: "theirPull",
    github: { seed: theirPull("mergeloop/config") },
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
    ...({
      group: "settings",
      endpoint: "proposeRepoConfig",
      method: "PUT",
      path: "/api/w/1/repos/o/r/config",
      body: json(REPO_SETTINGS),
      tool: {
        name: "propose_repo_config",
        args: { workspace: 1, repo: "o/r", settings: REPO_SETTINGS },
      },
    } as Route),
    variant: "readOnly",
    github: { seed: READ_ONLY },
  },
  {
    ...({
      group: "settings",
      endpoint: "proposeRepoConfig",
      method: "PUT",
      path: "/api/w/1/repos/o/r/config",
      body: json(REPO_SETTINGS),
      tool: {
        name: "propose_repo_config",
        args: { workspace: 1, repo: "o/r", settings: REPO_SETTINGS },
      },
    } as Route),
    variant: "theirBranch",
    github: { seed: theirBranch("mergeloop/config") },
  },
  {
    ...({
      group: "settings",
      endpoint: "proposeRepoConfig",
      method: "PUT",
      path: "/api/w/1/repos/o/r/config",
      body: json(REPO_SETTINGS),
      tool: {
        name: "propose_repo_config",
        args: { workspace: 1, repo: "o/r", settings: REPO_SETTINGS },
      },
    } as Route),
    variant: "theirPull",
    github: { seed: theirPull("mergeloop/config") },
  },
  { ...(PROPOSE as Route), variant: "otherBot", github: { seed: otherBot("mergeloop/config") } },
  { ...(PROPOSE as Route), variant: "spoofed", github: { seed: spoofed("mergeloop/config") } },
  { ...(PROPOSE as Route), variant: "theirHead", github: { seed: theirHead("mergeloop/config") } },
  { ...(PROPOSE as Route), variant: "squashed", github: { seed: squashed("mergeloop/config") } },
  {
    ...(PROPOSE as Route),
    variant: "pushRefused",
    github: { seed: WALK_SEED, fault: pushRefused },
  },
  {
    ...({
      group: "settings",
      endpoint: "proposeRepoConfig",
      method: "PUT",
      path: "/api/w/1/repos/o/r/config",
      body: json(REPO_SETTINGS),
      tool: {
        name: "propose_repo_config",
        args: { workspace: 1, repo: "o/r", settings: REPO_SETTINGS },
      },
    } as Route),
    variant: "ourPull",
    github: { seed: ourPull("mergeloop/config") },
  },
  {
    ...({
      group: "settings",
      endpoint: "proposeRepoConfig",
      method: "PUT",
      path: "/api/w/1/repos/o/r/config",
      body: json(REPO_SETTINGS),
      tool: {
        name: "propose_repo_config",
        args: { workspace: 1, repo: "o/r", settings: REPO_SETTINGS },
      },
    } as Route),
    variant: "labelsRefused",
    github: { seed: WALK_SEED, fault: labelsRefused },
  },
  {
    ...({
      group: "settings",
      endpoint: "proposeRepoConfig",
      method: "PUT",
      path: "/api/w/1/repos/o/r/config",
      body: json(REPO_SETTINGS),
      tool: {
        name: "propose_repo_config",
        args: { workspace: 1, repo: "o/r", settings: REPO_SETTINGS },
      },
    } as Route),
    variant: "noFile",
    github: { seed: {} },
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
    ...({
      group: "settings",
      endpoint: "updateRepoSkill",
      method: "POST",
      path: "/api/w/1/repos/o/r/skill",
      tool: { name: "update_repo_skill", args: { workspace: 1, repo: "o/r" } },
    } as Route),
    variant: "readOnly",
    github: { seed: READ_ONLY },
  },
  {
    ...({
      group: "settings",
      endpoint: "updateRepoSkill",
      method: "POST",
      path: "/api/w/1/repos/o/r/skill",
      tool: { name: "update_repo_skill", args: { workspace: 1, repo: "o/r" } },
    } as Route),
    variant: "theirBranch",
    github: { seed: theirBranch("mergeloop/skill") },
  },
  {
    ...({
      group: "settings",
      endpoint: "updateRepoSkill",
      method: "POST",
      path: "/api/w/1/repos/o/r/skill",
      tool: { name: "update_repo_skill", args: { workspace: 1, repo: "o/r" } },
    } as Route),
    variant: "theirPull",
    github: { seed: theirPull("mergeloop/skill") },
  },
  {
    group: "settings",
    endpoint: "updateRepo",
    method: "POST",
    path: "/api/w/1/repos/o/r/update",
    tool: { name: "update_repo", args: { workspace: 1, repo: "o/r" } },
  },
  {
    ...({
      group: "settings",
      endpoint: "updateRepo",
      method: "POST",
      path: "/api/w/1/repos/o/r/update",
      tool: { name: "update_repo", args: { workspace: 1, repo: "o/r" } },
    } as Route),
    variant: "readOnly",
    github: { seed: READ_ONLY },
  },
  {
    ...({
      group: "settings",
      endpoint: "updateRepo",
      method: "POST",
      path: "/api/w/1/repos/o/r/update",
      tool: { name: "update_repo", args: { workspace: 1, repo: "o/r" } },
    } as Route),
    variant: "theirBranch",
    github: { seed: theirBranch("mergeloop/config") },
  },
  {
    ...({
      group: "settings",
      endpoint: "updateRepo",
      method: "POST",
      path: "/api/w/1/repos/o/r/update",
      tool: { name: "update_repo", args: { workspace: 1, repo: "o/r" } },
    } as Route),
    variant: "theirPull",
    github: { seed: theirPull("mergeloop/config") },
  },
  {
    ...({
      group: "settings",
      endpoint: "updateRepo",
      method: "POST",
      path: "/api/w/1/repos/o/r/update",
      tool: { name: "update_repo", args: { workspace: 1, repo: "o/r" } },
    } as Route),
    variant: "ourPull",
    github: { seed: ourPull("mergeloop/config") },
  },
  {
    ...({
      group: "settings",
      endpoint: "updateRepo",
      method: "POST",
      path: "/api/w/1/repos/o/r/update",
      tool: { name: "update_repo", args: { workspace: 1, repo: "o/r" } },
    } as Route),
    variant: "theirHead",
    github: { seed: theirHead("mergeloop/config") },
  },
  {
    ...({
      group: "settings",
      endpoint: "updateRepo",
      method: "POST",
      path: "/api/w/1/repos/o/r/update",
      tool: { name: "update_repo", args: { workspace: 1, repo: "o/r" } },
    } as Route),
    variant: "squashed",
    github: { seed: squashed("mergeloop/config") },
  },
  {
    ...({
      group: "settings",
      endpoint: "updateRepo",
      method: "POST",
      path: "/api/w/1/repos/o/r/update",
      tool: { name: "update_repo", args: { workspace: 1, repo: "o/r" } },
    } as Route),
    variant: "settingsFails",
    github: { seed: WALK_SEED, fault: blobsFail },
  },
  {
    ...({
      group: "settings",
      endpoint: "updateRepo",
      method: "POST",
      path: "/api/w/1/repos/o/r/update",
      tool: { name: "update_repo", args: { workspace: 1, repo: "o/r" } },
    } as Route),
    variant: "skillFails",
    github: { seed: CURRENT, fault: blobsFail },
  },
  {
    group: "repos",
    endpoint: "repos",
    method: "GET",
    path: "/api/w/1/repos",
    tool: { name: "list_repos", args: { workspace: 1 } },
  },
  {
    group: "repos",
    endpoint: "repos",
    variant: "large",
    method: "GET",
    path: "/api/w/1/repos",
    tool: { name: "list_repos", args: { workspace: 1 } },
    github: { seed: LARGE },
  },
  {
    group: "repos",
    endpoint: "setRepo",
    method: "PUT",
    path: "/api/w/1/repos/o/r",
    body: json({ enabled: true }),
    tool: { name: "set_repo", args: { workspace: 1, repo: "o/r", enabled: true } },
  },
  {
    group: "repos",
    endpoint: "setRepo",
    variant: "admin",
    method: "PUT",
    path: "/api/w/1/repos/o/r",
    body: json({ enabled: true }),
    tool: { name: "set_repo", args: { workspace: 1, repo: "o/r", enabled: true } },
    github: { seed: seeded({ rights: { ghu_PLANTED0user0session0token0a1: ADMIN } }) },
  },
  {
    group: "repos",
    endpoint: "setRepo",
    variant: "reused",
    method: "PUT",
    path: "/api/w/1/repos/o/r",
    body: json({ enabled: true }),
    tool: { name: "set_repo", args: { workspace: 1, repo: "o/r", enabled: true } },
    github: { seed: WALK_SEED, fault: reused },
  },
  {
    group: "repos",
    endpoint: "setRepo",
    variant: "transferred",
    method: "PUT",
    path: "/api/w/1/repos/o/r",
    body: json({ enabled: true }),
    tool: { name: "set_repo", args: { workspace: 1, repo: "o/r", enabled: true } },
    github: { seed: WALK_SEED, fault: transferred },
  },
  {
    group: "pulls",
    endpoint: "queuePull",
    method: "PUT",
    path: "/api/w/1/repos/o/r/pulls/7/queue",
    body: { type: "application/json", text: '{"priority":true}' },
    tool: { name: "queue_pull", args: { workspace: 1, repo: "o/r", number: 7, priority: true } },
    github: { seed: PR_SEVEN },
  },
  {
    group: "pulls",
    endpoint: "dequeuePull",
    method: "DELETE",
    path: "/api/w/1/repos/o/r/pulls/7/queue",
    tool: { name: "dequeue_pull", args: { workspace: 1, repo: "o/r", number: 7 } },
    github: { seed: PR_SEVEN },
  },
  {
    group: "need",
    endpoint: "nextNeed",
    method: "GET",
    path: "/api/w/1/repos/o/r/pulls/7/next",
    tool: { name: "next_need", args: { workspace: 1, repo: "o/r", number: 7 } },
    github: { seed: PR_SEVEN },
  },
  {
    group: "agentReview",
    endpoint: "agentReview",
    method: "GET",
    path: "/api/w/1/repos/o/r/pulls/7/agent-review",
    tool: { name: "get_agent_review", args: { workspace: 1, repo: "o/r", number: 7 } },
    github: { seed: PR_SEVEN },
  },
  {
    group: "agentReview",
    endpoint: "retryAgentReview",
    method: "POST",
    path: "/api/w/1/repos/o/r/pulls/7/agent-review/retry",
    tool: { name: "retry_agent_review", args: { workspace: 1, repo: "o/r", number: 7 } },
    github: { seed: PR_SEVEN },
  },
  {
    group: "repos",
    endpoint: "pullStatus",
    method: "GET",
    path: "/api/w/1/repos/o/r/pulls/7/status",
    tool: { name: "pull_status", args: { workspace: 1, repo: "o/r", number: 7 } },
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
    endpoint: "setApiKey",
    variant: "echoed",
    method: "PUT",
    path: "/api/w/1/settings/api-keys/anthropic",
    body: json({ value: ECHOED_KEY }),
    tool: {
      name: "set_api_key",
      args: { workspace: 1, provider: "anthropic", value: ECHOED_KEY },
    },
    providers: { init: {} },
  },
  {
    group: "settings",
    endpoint: "setApiKey",
    variant: "down",
    method: "PUT",
    path: "/api/w/1/settings/api-keys/anthropic",
    body: json({ value: PROVIDER_KEY }),
    tool: {
      name: "set_api_key",
      args: { workspace: 1, provider: "anthropic", value: PROVIDER_KEY },
    },
    providers: { init: { modes: { "api.anthropic.com": "down" } } },
  },
  {
    group: "settings",
    endpoint: "setApiKey",
    variant: "limited",
    method: "PUT",
    path: "/api/w/1/settings/api-keys/anthropic",
    body: json({ value: PROVIDER_KEY }),
    tool: {
      name: "set_api_key",
      args: { workspace: 1, provider: "anthropic", value: PROVIDER_KEY },
    },
    providers: { init: { modes: { "api.anthropic.com": "limited" } } },
  },
  {
    group: "settings",
    endpoint: "setApiKey",
    variant: "timeout",
    method: "PUT",
    path: "/api/w/1/settings/api-keys/anthropic",
    body: json({ value: PROVIDER_KEY }),
    tool: {
      name: "set_api_key",
      args: { workspace: 1, provider: "anthropic", value: PROVIDER_KEY },
    },
    providers: { init: { modes: { "api.anthropic.com": "hang" } } },
  },
  {
    group: "settings",
    endpoint: "setApiKey",
    variant: "redirect",
    method: "PUT",
    path: "/api/w/1/settings/api-keys/anthropic",
    body: json({ value: PROVIDER_KEY }),
    tool: {
      name: "set_api_key",
      args: { workspace: 1, provider: "anthropic", value: PROVIDER_KEY },
    },
    providers: { init: { modes: { "api.anthropic.com": "redirect" } } },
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
    endpoint: "startChatgptLogin",
    variant: "down",
    method: "POST",
    path: "/api/w/1/settings/chatgpt",
    tool: { name: "start_chatgpt_login", args: { workspace: 1 } },
    providers: { init: { modes: { "auth.openai.com": "down" } } },
  },
  {
    group: "settings",
    endpoint: "startChatgptLogin",
    variant: "redirect",
    method: "POST",
    path: "/api/w/1/settings/chatgpt",
    tool: { name: "start_chatgpt_login", args: { workspace: 1 } },
    providers: { init: { modes: { "auth.openai.com": "redirect" } } },
  },
  {
    group: "settings",
    endpoint: "startChatgptLogin",
    variant: "intervalZero",
    method: "POST",
    path: "/api/w/1/settings/chatgpt",
    tool: { name: "start_chatgpt_login", args: { workspace: 1 } },
    providers: { init: { interval: "0" } },
  },
  {
    group: "settings",
    endpoint: "startChatgptLogin",
    variant: "intervalPast",
    method: "POST",
    path: "/api/w/1/settings/chatgpt",
    tool: { name: "start_chatgpt_login", args: { workspace: 1 } },
    providers: { init: { interval: "18446744073709551615" } },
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
    group: "settings",
    endpoint: "pollChatgptLogin",
    variant: "done",
    method: "POST",
    path: "/api/w/1/settings/chatgpt/poll",
    tool: { name: "poll_chatgpt_login", args: { workspace: 1 } },
    providers: { init: { signIn: "entered" }, device: { expires_at: T0_SECS + 900 } },
  },
  {
    group: "settings",
    endpoint: "pollChatgptLogin",
    variant: "slowDown",
    method: "POST",
    path: "/api/w/1/settings/chatgpt/poll",
    tool: { name: "poll_chatgpt_login", args: { workspace: 1 } },
    providers: { init: { signIn: "slowDown" } },
  },
  {
    group: "settings",
    endpoint: "pollChatgptLogin",
    variant: "denied",
    method: "POST",
    path: "/api/w/1/settings/chatgpt/poll",
    tool: { name: "poll_chatgpt_login", args: { workspace: 1 } },
    providers: { init: { signIn: "denied" } },
  },
  {
    group: "settings",
    endpoint: "pollChatgptLogin",
    variant: "down",
    method: "POST",
    path: "/api/w/1/settings/chatgpt/poll",
    tool: { name: "poll_chatgpt_login", args: { workspace: 1 } },
    providers: { init: { signIn: "entered", modes: { "auth.openai.com": "down" } } },
  },
  {
    group: "settings",
    endpoint: "pollChatgptLogin",
    variant: "exchangeLost",
    method: "POST",
    path: "/api/w/1/settings/chatgpt/poll",
    tool: { name: "poll_chatgpt_login", args: { workspace: 1 } },
    providers: { init: { signIn: "entered", exchange: "lost" } },
  },
  {
    group: "settings",
    endpoint: "pollChatgptLogin",
    variant: "expired",
    method: "POST",
    path: "/api/w/1/settings/chatgpt/poll",
    tool: { name: "poll_chatgpt_login", args: { workspace: 1 } },
    providers: { init: { signIn: "entered" }, device: { expires_at: T0_SECS } },
  },
  {
    group: "settings",
    endpoint: "pollChatgptLogin",
    variant: "signedIn",
    method: "POST",
    path: "/api/w/1/settings/chatgpt/poll",
    tool: { name: "poll_chatgpt_login", args: { workspace: 1 } },
    providers: {
      init: { signIn: "entered" },
      device: { expires_at: T0_SECS + 900 },
      signedIn: true,
    },
  },
  {
    group: "settings",
    endpoint: "pollChatgptLogin",
    variant: "redirect",
    method: "POST",
    path: "/api/w/1/settings/chatgpt/poll",
    tool: { name: "poll_chatgpt_login", args: { workspace: 1 } },
    providers: { init: { modes: { "auth.openai.com": "redirect" } } },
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
    endpoint: "checkout",
    variant: "blip",
    method: "POST",
    path: "/api/w/1/billing/checkout",
    tool: { name: "start_checkout", args: { workspace: 1 } },
    stripe: { faults: [{ when: CREATE, fault: { kind: "outage", status: 503 }, times: 1 }] },
  },
  {
    group: "billing",
    endpoint: "checkout",
    variant: "lostReply",
    method: "POST",
    path: "/api/w/1/billing/checkout",
    tool: { name: "start_checkout", args: { workspace: 1 } },
    stripe: { faults: [{ when: CREATE, fault: { kind: "lose" }, times: 1 }] },
  },
  {
    group: "billing",
    endpoint: "checkout",
    variant: "refused",
    method: "POST",
    path: "/api/w/1/billing/checkout",
    tool: { name: "start_checkout", args: { workspace: 1 } },
    stripe: { faults: [{ when: CREATE, fault: { kind: "outage", status: 402 }, times: 9 }] },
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
    endpoint: "portal",
    variant: "down",
    method: "POST",
    path: "/api/w/1/billing/portal",
    tool: { name: "open_billing_portal", args: { workspace: 1 } },
    stripe: { faults: [{ when: () => true, fault: { kind: "outage", status: 500 }, times: 99 }] },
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
  // The payload says what Stripe does not: only Stripe's own word is stored.
  {
    group: "webhooks",
    endpoint: "stripe",
    method: "POST",
    path: "/webhooks/stripe",
    body: json({ type: "customer.subscription.updated", data: { object: LYING_SUB } }),
    stripe: { sign: "signed" },
  },
  {
    group: "webhooks",
    endpoint: "stripe",
    variant: "unsigned",
    method: "POST",
    path: "/webhooks/stripe",
    body: { type: "application/json", text: "{not json" },
    stripe: { sign: "unsigned" },
  },
  {
    group: "webhooks",
    endpoint: "stripe",
    variant: "theirs",
    method: "POST",
    path: "/webhooks/stripe",
    body: json({ type: "customer.subscription.updated", data: { object: { id: "sub_theirs" } } }),
    stripe: { sign: "signed" },
  },
  {
    group: "webhooks",
    endpoint: "stripe",
    variant: "down",
    method: "POST",
    path: "/webhooks/stripe",
    body: json({ type: "customer.subscription.deleted", data: { object: LYING_SUB } }),
    stripe: {
      sign: "signed",
      faults: [{ when: () => true, fault: { kind: "outage", status: 503 }, times: 99 }],
    },
  },
  {
    group: "webhooks",
    endpoint: "stripe",
    variant: "blip",
    method: "POST",
    path: "/webhooks/stripe",
    body: json({ type: "customer.subscription.updated", data: { object: LYING_SUB } }),
    stripe: {
      sign: "signed",
      faults: [{ when: () => true, fault: { kind: "outage", status: 502 }, times: 1 }],
    },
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
