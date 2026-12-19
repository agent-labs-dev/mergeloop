// Wrong ports the walk, or the comparison with the Rust, must reject. For each group: one that does nothing (every route answers
// 200 with an empty body) and one that does everything (the real handlers, blind to who calls: a
// workspace route takes every caller as a user of every workspace; a flow is handed the
// signed-in user's browser whatever the request held). And three subtly wrong ways to store a
// model key, which answer every status right: one writes to a workspace named in the body, one
// writes before it checks the caller, one writes before the provider takes the key. And three
// wrong ways to read history: one reads every tenant's rows, one drops a page's cursor, one
// computes the statistics over the wrong window.
import { BadGateway, Conflict, Unprocessable } from "@mergeloop/api/errors";
import { PORTS, QueueHandlers, ReposHandlers, SettingsHandlers } from "@mergeloop/api/handlers";
import { CurrentCaller } from "@mergeloop/auth";
import { RepoName } from "@mergeloop/core";
import { type Files, NotMergeLoops } from "@mergeloop/github";
import type { StoreError } from "@mergeloop/store/errors";
import {
  apiKeySecret,
  CHATGPT_DEVICE_LOGIN,
  CHATGPT_LOGIN,
  Scope,
  Vault,
  type VaultShape,
} from "@mergeloop/vault";
import { History, Workspaces } from "@mergeloop/workspace";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import {
  Headers,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  type HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import {
  githubRequest,
  jsonOf,
  type Method,
  sendText,
} from "../../../github/src/http/transport.ts";
import { at, type Json } from "../../../github/src/wire/json.ts";
import { workspace } from "../../src/common.ts";
import {
  AgentReviewLive,
  AuthLive,
  BillingLive,
  ChangelogLive,
  type DeviceLogin,
  type GROUPS,
  type KeyCheck,
  ModelProviders,
  NeedLive,
  OAuthLive,
  ProviderFailed,
  PullsLive,
  QueueLive,
  ReposLive,
  ReviewSettingsLive,
  ReviewStatsLive,
  SettingsLive,
  V1Live,
  WebhooksLive,
} from "../../src/index.ts";
import { PullStatus } from "../../src/pullStatus.ts";
import { QueueLanes, make as queuePort } from "../../src/queue.ts";
import { GitHubAccess, type Installation } from "../../src/repoGitHub.ts";
import { installationToken } from "../fakeGitHub.ts";
import { headersOf, TOKENS } from "../routes.ts";
import { REPOS } from "../seed.ts";
import { ProviderHttp } from "../support.ts";

type Group = (typeof GROUPS)[number];

const LIVE = {
  auth: AuthLive,
  oauth: OAuthLive,
  settings: SettingsLive,
  repos: ReposLive,
  reviewSettings: ReviewSettingsLive,
  queue: QueueLive,
  reviewStats: ReviewStatsLive,
  billing: BillingLive,
  webhooks: WebhooksLive,
  changelog: ChangelogLive,
  v1: V1Live,
  pulls: PullsLive,
  agentReview: AgentReviewLive,
  need: NeedLive,
} as const;
type AnyPort = Record<
  string,
  (request: {
    readonly request: HttpServerRequest.HttpServerRequest;
  }) => Effect.Effect<unknown, unknown, unknown>
>;

const key = (g: Group) => PORTS[g] as unknown as Layer.Layer<never> & Effect.Effect<AnyPort>;

/** Every route of `group` answers 200, empty, whoever asks and whatever was stored. */
export const doNothing = (group: Group, endpoints: ReadonlyArray<string>) =>
  Layer.succeed(
    PORTS[group] as never,
    Object.fromEntries(
      endpoints.map((e) => [e, () => Effect.succeed(HttpServerResponse.empty({ status: 200 }))]),
    ) as never,
  ) as unknown as Layer.Layer<never, never, never>;

/** Every repo the walk's workspaces have, as a user who reads them all would read them. */
/** The seed's id of the repo `name`. */
const seededId = (name: RepoName) =>
  Object.values(REPOS).find((r) => r.name === name.toString())?.repoId ?? 0;
const EVERY_REPO = Object.values(REPOS).map((r) => r.name);

/** A caller who is everyone: a user of every workspace, who reads every repo. */
const everyone = {
  _tag: "User",
  // Who the limiter counts them as: the walk's user.
  signedIn: { login: "ada" },
  workspace: (id: number) => Effect.succeed(id),
  workspaceRepos: (id: number) =>
    Effect.succeed([
      id,
      {
        names: EVERY_REPO,
        keys: new Set(EVERY_REPO.map((n) => n.toLowerCase())),
        ids: new Map(Object.values(REPOS).map((r) => [r.name.toLowerCase(), r.repoId])),
      },
    ]),
  repo: (id: number) => Effect.succeed(id),
  repoAdmin: (id: number) => Effect.succeed(id),
  // The repo of that name, as the seed has it: GitHub's id, on the installation that holds it.
  repoOn: (repo: RepoName) =>
    Effect.succeed({
      repoId: seededId(repo),
      name: repo,
      installation: Option.fromNullishOr(
        Object.values(REPOS).find((r) => r.name === repo.toString())?.installationId,
      ),
    }),
  repoIdIn: (_id: number, repo: RepoName) => Effect.succeed(seededId(repo)),
  // Any repo of that name, as the seed's: its id, whichever workspace holds it.
  repoAdminNow: (id: number, repo: RepoName) =>
    Effect.succeed({ installationId: id, repoId: seededId(repo), name: repo }),
  user: Effect.succeed({ login: "ada", installations: [] }),
  // Every repo's writer, with the signed-in user's GitHub token, which GitHub takes.
  githubToken: Effect.succeed(Redacted.make(`ghu_${TOKENS.user}`)),
} as never;

/** The real handlers of `group`, each run as `everyone`, with the user's browser. */
export const doEverything = (group: Group) =>
  Layer.effect(
    PORTS[group] as never,
    Effect.map(key(group), (port) =>
      Object.fromEntries(
        Object.entries(port).map(([e, handler]) => [
          e,
          (request: { readonly request: HttpServerRequest.HttpServerRequest }) =>
            Effect.provideService(
              handler({
                ...request,
                request: request.request.modify({
                  headers: Headers.fromInput({ ...request.request.headers, ...headersOf("user") }),
                }),
              }),
              CurrentCaller,
              everyone,
            ),
        ]),
      ),
    ),
  ).pipe(Layer.provide(LIVE[group] as unknown as Layer.Layer<never>)) as unknown as Layer.Layer<
    never,
    never,
    never
  >;

type Request = {
  readonly params: { readonly id: number; readonly provider: string };
  readonly payload: { readonly value: string };
  readonly request: HttpServerRequest.HttpServerRequest;
};
type SetApiKey = (request: Request) => Effect.Effect<unknown, unknown, unknown>;

/** The real settings port, its `setApiKey` replaced by `make`'s. */
const settingsWith = (
  make: (deps: {
    readonly vault: VaultShape;
    readonly providers: Context.Service.Shape<typeof ModelProviders>;
    readonly real: Record<string, SetApiKey>;
  }) => SetApiKey,
) =>
  Layer.effect(
    SettingsHandlers,
    Effect.gen(function* () {
      const real = (yield* SettingsHandlers) as unknown as Record<string, SetApiKey>;
      const setApiKey = make({ vault: yield* Vault, providers: yield* ModelProviders, real });
      return { ...real, setApiKey } as never;
    }),
  ).pipe(Layer.provide(SettingsLive)) as unknown as Layer.Layer<never, never, never>;

const secretOf = (r: Request) => apiKeySecret(r.params.provider as "anthropic");

/** Checks the caller against the path's workspace, then stores the key in the body's. */
export const writesToTheBodysWorkspace = settingsWith(
  ({ vault, real }) =>
    (r) =>
      Effect.gen(function* () {
        const id = yield* workspace(r.params.id);
        const body = JSON.parse(yield* r.request.text) as Record<string, unknown>;
        const target = Number(body.workspace ?? body.workspace_id ?? body.installation_id ?? id);
        yield* vault.set(Scope.installation(target), secretOf(r), r.payload.value);
        return yield* (real.settings as SetApiKey)(r);
      }),
);

/** Stores the key, then checks the caller. */
export const writesBeforeTheCallerCheck = settingsWith(
  ({ vault, real }) =>
    (r) =>
      Effect.gen(function* () {
        yield* vault.set(Scope.installation(r.params.id), secretOf(r), r.payload.value);
        return yield* (real.setApiKey as SetApiKey)(r);
      }),
);

/** Checks the caller, stores the key, then asks the provider whether it takes it. */
export const writesBeforeTheProviderCheck = settingsWith(
  ({ vault, providers, real }) =>
    (r) =>
      Effect.gen(function* () {
        const id = yield* workspace(r.params.id);
        yield* vault.set(Scope.installation(id), secretOf(r), r.payload.value);
        const check = yield* providers
          .checkApiKey("anthropic", Redacted.make(r.payload.value))
          .pipe(Effect.mapError((e) => new BadGateway({ message: e.message })));
        if (check._tag === "Invalid") return yield* new Unprocessable({ message: check.why });
        return yield* (real.settings as SetApiKey)(r);
      }),
);

type Reads = Context.Service.Shape<typeof History>;

/** The real queue port, over `History` as `wrap` reads it. */
const queueOver = (wrap: (h: Reads) => Reads) =>
  Layer.effect(
    QueueHandlers,
    Effect.gen(function* () {
      return queuePort(
        wrap(yield* History),
        yield* QueueLanes,
        yield* PullStatus,
        yield* GitHubAccess,
      );
    }),
  ) as unknown as Layer.Layer<never, never, never>;

/** Every installation the walk's world has. */
const EVERY_INSTALLATION = [1, 2];

/**
 * Reads every installation's rows wherever it is asked for one: a store whose tenant predicate
 * was left out. The repo ids it is handed still filter: so only a repo that moved between
 * installations, whose id both hold, shows the leak.
 */
export const readsAllTenants = queueOver((h) => {
  const all = <A>(read: (id: number) => Effect.Effect<ReadonlyArray<A>, StoreError>) =>
    Effect.map(Effect.forEach(EVERY_INSTALLATION, read), (rows) => rows.flat());
  return {
    ...h,
    exits: (q, now) =>
      Effect.map(
        all((installationId) => h.exits({ ...q, installationId }, now)),
        (rows) => [...rows].sort((a, b) => b.id - a.id).slice(0, q.limit),
      ),
    repos: (_, ids) => all((id) => h.repos(id, ids)),
  };
});

/** Answers history with its page, but never the cursor to the next. */
export const pageWithoutCursor = Layer.effect(
  QueueHandlers,
  Effect.gen(function* () {
    const real = queuePort(
      yield* History,
      yield* QueueLanes,
      yield* PullStatus,
      yield* GitHubAccess,
    );
    return {
      ...real,
      history: (r: Parameters<typeof real.history>[0]) =>
        Effect.map(real.history(r), (page) => ({ ...(page as object), next: null })),
    } as never;
  }),
) as unknown as Layer.Layer<never, never, never>;

/** Pages on with the cursor, but drops the filters once it has one: outcome, author, repo. */
export const cursorDropsItsFilters = Layer.effect(
  QueueHandlers,
  Effect.gen(function* () {
    const real = queuePort(
      yield* History,
      yield* QueueLanes,
      yield* PullStatus,
      yield* GitHubAccess,
    );
    type Request = Parameters<typeof real.history>[0];
    return {
      ...real,
      history: (r: Request) =>
        real.history(
          r.query.before === undefined
            ? r
            : {
                ...r,
                query: { days: r.query.days, before: r.query.before },
              },
        ),
    } as never;
  }),
) as unknown as Layer.Layer<never, never, never>;

/** The statistics a day off: each window reaches one day further back than it should. */
export const statsOverTheWrongWindow = queueOver((h) => ({
  ...h,
  exitStats: (id, slice, fromDays, toDays, now) =>
    h.exitStats(id, slice, fromDays + 1, toDays, now),
  developerStats: (id, slice, days, now) => h.developerStats(id, slice, days + 1, now),
  stepStats: (id, slice, days, now) => h.stepStats(id, slice, days + 1, now),
  spendStats: (id, slice, days, now) => h.spendStats(id, slice, days + 1, now),
}));

// Wrong ways to change a repo on GitHub, each answering most requests right.

/** The settings port over a `GitHubAccess` whose installations `wrap` changes. */
const settingsOverAccess = (wrap: (i: Installation) => Installation) =>
  SettingsLive.pipe(
    Layer.provide(
      Layer.effect(
        GitHubAccess,
        Effect.map(GitHubAccess, (real) =>
          GitHubAccess.of({
            ...real,
            withInstallation: (id, f) => real.withInstallation(id, (i) => f(wrap(i))),
          }),
        ),
      ).pipe(Layer.provide(GitHubAccess.layer)),
    ),
  ) as unknown as Layer.Layer<never, never, never>;

/** Puts a PR's labels on with the App's installation token, not the caller's. */
export const labelsAsTheApp = settingsOverAccess((i) => ({
  ...i,
  http: HttpClient.mapRequest(i.http, (req) =>
    req.url.includes("/labels") ? HttpClientRequest.bearerToken(req, installationToken(1)) : req,
  ),
}));

/** Pushes each proposal to a branch of its own, so a PR open already gets a second beside it. */
export const secondPullRequest = settingsOverAccess((i) => ({
  ...i,
  files: {
    ...i.files,
    proposeFile: (repo, p, ledger) =>
      i.files.proposeFile(repo, { ...p, branch: `${p.branch}-again` }, ledger),
  },
}));

/** The Rust's `propose_file`: force-pushes the branch and edits the open PR, whoever's they are. */
/** The Rust's `propose_file`, sent raw: a forced push, the open PR edited or one opened. */
const rawPropose = (i: Installation, repo: RepoName, p: Files.Proposal) =>
  Effect.gen(function* () {
    const send = (method: Method, path: string, body?: Json) =>
      Effect.flatMap(
        sendText(
          i.http,
          path,
          Effect.succeed(githubRequest(method, path, installationToken(1), body)),
        ),
        (sent) => jsonOf(path, sent),
      );
    const base = `/repos/${repo.toString()}`;
    const tree: Array<Json> = [];
    for (const [path, text] of p.files) {
      const blob = yield* send("POST", `${base}/git/blobs`, {
        content: Buffer.from(text).toString("base64"),
        encoding: "base64",
      });
      tree.push({ path, mode: "100644", type: "blob", sha: at(blob.body, "sha") });
    }
    for (const path of p.removed) tree.push({ path, mode: "100644", type: "blob", sha: null });
    const parent = yield* send("GET", `${base}/git/commits/${p.base.sha}`);
    const made = yield* send("POST", `${base}/git/trees`, {
      base_tree: at(parent.body, "tree", "sha"),
      tree,
    });
    const commit = yield* send("POST", `${base}/git/commits`, {
      message: p.title,
      tree: at(made.body, "sha"),
      parents: [p.base.sha],
    });
    const sha = at(commit.body, "sha");
    const pushed = yield* send("PATCH", `${base}/git/refs/heads/${p.branch}`, {
      sha,
      force: true,
    });
    if (pushed.status === 422) {
      yield* send("POST", `${base}/git/refs`, { ref: `refs/heads/${p.branch}`, sha });
    }
    const open = yield* send("GET", `${base}/pulls?state=open&head=o:${p.branch}`);
    const number = at(open.body, 0, "number");
    const pr =
      typeof number === "number"
        ? yield* send("PATCH", `${base}/pulls/${number}`, { title: p.title, body: p.body })
        : yield* send("POST", `${base}/pulls`, {
            title: p.title,
            body: p.body,
            head: p.branch,
            base: p.base.branch,
          });
    return {
      number: at(pr.body, "number") as number,
      url: at(pr.body, "html_url") as string,
      head: sha as string,
    };
  });

/** The Rust's `propose_file`: force-pushes the branch and edits the open PR, whoever's they are. */
export const writesAnyBranch = settingsOverAccess((i) => ({
  ...i,
  files: {
    ...i.files,
    ownership: (repo, branch) =>
      Effect.map(
        Effect.all([i.files.openPrs(repo, branch), i.files.branchHead(repo, branch)]),
        ([prs, head]) => ({ prs, head: Option.map(head, (h) => h.sha) }),
      ),
    proposeFile: (repo, p) => rawPropose(i, repo, p),
  },
}));

/** Pushes for whoever reads the repo, as the Rust does: GitHub is never asked whether they may. */
export const asksNoPush = settingsOverAccess((i) => ({
  ...i,
  http: HttpClient.transform(i.http, (sent, req) =>
    req.method === "GET" && req.url.endsWith("/repos/o/r")
      ? // The caller's own `/repos/o/r` read, answered as a writer's, unasked.
        Effect.succeed(
          HttpClientResponse.fromWeb(
            req,
            new Response('{"permissions":{"push":true}}', { status: 200 }),
          ),
        )
      : sent,
  ),
}));

/** Stores a repo turned on or off, then asks whether the caller may turn it: GitHub's word comes late. */
export const storesBeforeTheAdminCheck = Layer.effect(
  ReposHandlers,
  Effect.gen(function* () {
    const real = yield* ReposHandlers;
    const workspaces = yield* Workspaces;
    return {
      ...real,
      setRepo: (r: Parameters<typeof real.setRepo>[0]) =>
        Effect.gen(function* () {
          const id = typeof r.params.id === "number" ? r.params.id : -1;
          const name = Option.getOrThrow(RepoName.parse(`${r.params.owner}/${r.params.name}`));
          const repoId = yield* Effect.orDie(workspaces.repoId(id, name));
          if (Option.isSome(repoId)) {
            yield* Effect.orDie(
              workspaces.setEnabled(
                id,
                { repoId: repoId.value, name },
                Option.fromNullishOr(r.payload.enabled),
                Date.UTC(2026, 11, 8, 12),
              ),
            );
          }
          return yield* real.setRepo(r);
        }),
    } as never;
  }),
).pipe(Layer.provide(ReposLive)) as unknown as Layer.Layer<never, never, never>;

/** Takes any `[bot]` for MergeLoop's: every bot's login, as GitHub answers it, read as the App's. */
export const anyBotIsOurs = SettingsLive.pipe(
  Layer.provide(
    Layer.unwrap(
      Effect.map(HttpClient.HttpClient, (client) =>
        // Fresh: the app's own instance, over the plain client, would be shared otherwise.
        Layer.fresh(GitHubAccess.layer).pipe(
          Layer.provide(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.transformResponse(client, (sent) =>
                Effect.flatMap(sent, (res) =>
                  Effect.map(res.text, (text) =>
                    HttpClientResponse.fromWeb(
                      res.request,
                      new Response(
                        text
                          .replace(/"login":"[^"]+\[bot\]"/g, '"login":"mp[bot]"')
                          .replace(/"login":"renovate"/g, '"login":"mp"'),
                        { status: res.status, headers: res.headers },
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  ),
) as unknown as Layer.Layer<never, never, never>;

/** Updates MergeLoop's open PR's title and body, but pushes the file to a branch of its own. */
export const bodyElsewhere = settingsOverAccess((i) => ({
  ...i,
  files: {
    ...i.files,
    proposeFile: (repo, p, ledger) =>
      Effect.gen(function* () {
        const open = (yield* i.files.openPrs(repo, p.branch)).find(
          (pr) => pr.base === p.base.branch,
        );
        if (open === undefined) return yield* i.files.proposeFile(repo, p, ledger);
        const pushed = yield* rawPropose(i, repo, { ...p, branch: `${p.branch}-new` });
        yield* rawPatch(i, repo, open.number, p);
        return { number: open.number, url: open.url, head: pushed.head };
      }),
  },
}));

const rawPatch = (i: Installation, repo: RepoName, number: number, p: Files.Proposal) =>
  Effect.flatMap(
    sendText(
      i.http,
      "PATCH pull",
      Effect.succeed(
        githubRequest("PATCH", `/repos/${repo.toString()}/pulls/${number}`, installationToken(1), {
          title: p.title,
          body: p.body,
        }),
      ),
    ),
    (sent) => jsonOf("PATCH pull", sent),
  );

/** Reads what the branch and its PRs are, as ours does, then pushes with a forced update. */
export const forcedPush = settingsOverAccess((i) => ({
  ...i,
  files: {
    ...i.files,
    proposeFile: (repo, p) =>
      Effect.gen(function* () {
        const prs = yield* i.files.openPrs(repo, p.branch);
        const head = yield* i.files.branchHead(repo, p.branch);
        if (prs.some((pr) => !pr.ours) || Option.exists(head, (h) => !h.vouched)) {
          return yield* new NotMergeLoops({ why: "not MergeLoop's" });
        }
        return yield* rawPropose(i, repo, p);
      }),
  },
}));

/** Takes a branch for MergeLoop's by its head commit's author field alone. */
const byAuthor = (i: Installation, repo: RepoName, branch: string) =>
  Effect.gen(function* () {
    const prs = yield* i.files.openPrs(repo, branch);
    const read = yield* Effect.flatMap(
      sendText(
        i.http,
        "GET branch",
        Effect.succeed(
          githubRequest(
            "GET",
            `/repos/${repo.toString()}/branches/${encodeURIComponent(branch)}`,
            installationToken(1),
          ),
        ),
      ),
      (sent) => jsonOf("GET branch", sent),
    );
    const author = at(read.body, "commit", "author", "login");
    if (prs.some((pr) => !pr.ours) || (read.status === 200 && author !== "mp[bot]")) {
      return yield* new NotMergeLoops({ why: "not MergeLoop's" });
    }
    const sha = at(read.body, "commit", "sha");
    return { prs, head: read.status === 200 ? Option.some(sha as string) : Option.none<string>() };
  });

export const authorOnly = settingsOverAccess((i) => ({
  ...i,
  files: {
    ...i.files,
    ownership: (repo, branch) => byAuthor(i, repo, branch),
    proposeFile: (repo, p) =>
      Effect.flatMap(byAuthor(i, repo, p.branch), () => rawPropose(i, repo, p)),
  },
}));

/** Refuses its own branch left by a proposal cut before its PR: a retry never finishes it. */
export const refusesItsLeftovers = settingsOverAccess((i) => ({
  ...i,
  files: {
    ...i.files,
    proposeFile: (repo, p, ledger) =>
      Effect.gen(function* () {
        const prs = yield* i.files.openPrs(repo, p.branch);
        const head = yield* i.files.branchHead(repo, p.branch);
        if (prs.length === 0 && Option.isSome(head)) {
          return yield* new NotMergeLoops({ why: "a branch is there already" });
        }
        return yield* i.files.proposeFile(repo, p, ledger);
      }),
  },
}));

/**
 * Takes a branch for MergeLoop's by its PRs alone: its head whatever GitHub shows, so an update
 * queues a head it did not make.
 */
export const queuesHeadItDidNotMake = settingsOverAccess((i) => ({
  ...i,
  files: {
    ...i.files,
    ownership: (repo, branch) =>
      Effect.gen(function* () {
        const prs = yield* i.files.openPrs(repo, branch);
        if (prs.some((pr) => !pr.ours)) return yield* new NotMergeLoops({ why: "not MergeLoop's" });
        const head = yield* i.files.branchHead(repo, branch);
        return { prs, head: Option.map(head, (h) => h.sha) };
      }),
  },
}));

/** Takes its open PRs out of the queue, as the caller, before it asks whether they are its own. */
export const writesBeforeRefusing = settingsOverAccess((i) => ({
  ...i,
  files: {
    ...i.files,
    ownership: (repo, branch, ledger) =>
      Effect.gen(function* () {
        for (const pr of yield* i.files.openPrs(repo, branch)) {
          yield* sendText(
            i.http,
            "DELETE label",
            Effect.succeed(
              githubRequest(
                "DELETE",
                `/repos/${repo.toString()}/issues/${pr.number}/labels/mergeloop`,
                `ghu_${TOKENS.user}`,
              ),
            ),
          );
        }
        return yield* i.files.ownership(repo, branch, ledger);
      }),
  },
}));

/**
 * Asks GitHub which repo the caller administers, then writes to the store's row of that name, as
 * the Rust keys by name: after a name is reused, the former repository's.
 */
export const writesTheStoredRow = Layer.effect(
  ReposHandlers,
  Effect.gen(function* () {
    const real = yield* ReposHandlers;
    const workspaces = yield* Workspaces;
    return {
      ...real,
      setRepo: (r: Parameters<typeof real.setRepo>[0]) =>
        Effect.flatMap(CurrentCaller, (caller) =>
          Effect.provideService(real.setRepo(r), CurrentCaller, {
            ...caller,
            repoAdminNow: (id, repo) =>
              Effect.gen(function* () {
                const admin = yield* caller.repoAdminNow(id, repo);
                const stored = yield* Effect.orDie(workspaces.repoId(id, repo));
                return { ...admin, repoId: Option.getOrElse(stored, () => admin.repoId) };
              }),
          }),
        ),
    } as never;
  }),
).pipe(Layer.provide(ReposLive)) as unknown as Layer.Layer<never, never, never>;

/** Passes GitHub's own text on, as the Rust does: a failed proposal's 502, a refused push's 409. */
export const showsGitHubsText = settingsOverAccess((i) => ({
  ...i,
  files: {
    ...i.files,
    proposeFile: (repo, p, ledger) =>
      Effect.catch(i.files.proposeFile(repo, p, ledger), (e) =>
        e._tag === "GitHubFailed"
          ? Effect.fail(new BadGateway({ message: e.reason }) as never)
          : e._tag === "PushRefused"
            ? Effect.fail(
                new Conflict({ message: `GitHub refused MergeLoop's push: ${e.why}` }) as never,
              )
            : Effect.fail(e),
      ),
  },
}));

/** Lists the installation's repos, as the Rust does, and says how many there are past the cap. */
export const countsUnreadable = Layer.effect(
  ReposHandlers,
  Effect.gen(function* () {
    const real = yield* ReposHandlers;
    const access = yield* GitHubAccess;
    return {
      ...real,
      repos: (r: Parameters<typeof real.repos>[0]) =>
        Effect.flatMap(workspace(r.params.id), (id) =>
          access.withInstallation(id, (i) =>
            Effect.flatMap(Effect.orDie(i.installations.repositories(id)), (listing) =>
              listing._tag === "TooLarge"
                ? Effect.fail(
                    new Conflict({
                      message: `This installation has ${listing.total} repos: MergeLoop lists at most 5000.`,
                    }),
                  )
                : real.repos(r),
            ),
          ),
        ),
    } as never;
  }),
).pipe(Layer.provide(ReposLive)) as unknown as Layer.Layer<never, never, never>;

/** Turns a repo on or off on the cached admin check: a signed-in user's never asked of GitHub. */
export const adminFromCache = Layer.effect(
  ReposHandlers,
  Effect.gen(function* () {
    const real = yield* ReposHandlers;
    return {
      ...real,
      setRepo: (r: Parameters<typeof real.setRepo>[0]) =>
        Effect.flatMap(CurrentCaller, (caller) =>
          Effect.provideService(real.setRepo(r), CurrentCaller, {
            ...caller,
            // The cached check, and the repo of that name as the seed has it: GitHub not asked.
            repoAdminNow: (id, repo) =>
              Effect.map(caller.repoAdmin(id, repo), (installationId) => ({
                installationId,
                repoId: seededId(repo),
                name: repo,
              })),
          }),
        ),
    } as never;
  }),
).pipe(Layer.provide(ReposLive)) as unknown as Layer.Layer<never, never, never>;

// Four wrong ways to call a model provider, each answering every status the walk's plain routes
// expect: one passes the provider's error body to the caller; one takes a provider down for a
// key refused; one keeps a finished sign-in's login in the sign-in first and copies it, so a cut
// and a repeat copy it twice, over the job's refresh. (The fourth, storing the key before the
// provider answered, is `writesBeforeTheProviderCheck` above.)

/** The real settings port over `providers` in place of the deployment's. */
const settingsOverProviders = (
  providers: Layer.Layer<ModelProviders, never, ProviderHttp | ModelProviders>,
) => SettingsLive.pipe(Layer.provide(providers)) as unknown as Layer.Layer<never, never, never>;

/** Checks a key with the Rust's request, and passes the provider's body on as its words. */
export const passesTheProviderBody = settingsOverProviders(
  Layer.effect(
    ModelProviders,
    Effect.gen(function* () {
      const client = yield* ProviderHttp;
      const real = yield* ModelProviders;
      return ModelProviders.of({
        ...real,
        checkApiKey: (_provider, key) =>
          client
            .execute(
              HttpClientRequest.get("https://api.anthropic.com/v1/models?limit=1", {
                headers: { "x-api-key": Redacted.value(key), "anthropic-version": "2023-06-01" },
              }),
            )
            .pipe(
              Effect.timeout("15 seconds"),
              Effect.flatMap((res) =>
                Effect.map(res.text, (text): KeyCheck | ProviderFailed =>
                  res.status < 300
                    ? { _tag: "Valid" }
                    : res.status === 401 || res.status === 403
                      ? { _tag: "Invalid", why: text }
                      : new ProviderFailed({ message: text }),
                ),
              ),
              Effect.catch((e) =>
                Effect.succeed(new ProviderFailed({ message: String((e as Error).message) })),
              ),
              Effect.flatMap((r) =>
                r instanceof ProviderFailed ? Effect.fail(r) : Effect.succeed(r),
              ),
            ),
      });
    }),
  ),
);

/** Takes any failure to check a key for the provider refusing it. */
export const downIsInvalid = settingsOverProviders(
  Layer.effect(
    ModelProviders,
    Effect.map(ModelProviders, (real) =>
      ModelProviders.of({
        ...real,
        checkApiKey: (provider, key) =>
          real
            .checkApiKey(provider, key)
            .pipe(
              Effect.catchTag("ProviderFailed", (e) =>
                Effect.succeed({ _tag: "Invalid", why: e.message } as KeyCheck),
              ),
            ),
      }),
    ),
  ),
);

type Poll = (r: {
  readonly params: { readonly id: number };
}) => Effect.Effect<unknown, unknown, CurrentCaller>;

/**
 * Keeps a finished sign-in's login in the sign-in before it copies it to the login, so either
 * write can be cut; a poll that finds a login kept so copies it again.
 */
export const storesLoginTwice = Layer.effect(
  SettingsHandlers,
  Effect.gen(function* () {
    const real = (yield* SettingsHandlers) as unknown as Record<"settings", Poll>;
    const vault = yield* Vault;
    const providers = yield* ModelProviders;
    const pollChatgptLogin: Poll = (r) =>
      Effect.gen(function* () {
        const id = yield* workspace(r.params.id);
        const scope = Scope.installation(id);
        const read = yield* vault.get(scope, CHATGPT_DEVICE_LOGIN);
        if (Option.isNone(read)) return yield* new Conflict({ message: "no ChatGPT sign-in" });
        const device = JSON.parse(Redacted.value(read.value.value)) as DeviceLogin & {
          staged?: { json: string; hint: string };
        };
        let staged = device.staged;
        if (staged === undefined) {
          const polled = yield* providers.pollChatGpt(device);
          if (polled._tag !== "Entered") return yield* real.settings(r);
          const login = yield* providers.exchangeChatGpt(polled.grant);
          staged = { json: Redacted.value(login.json), hint: login.hint };
          yield* vault.setWithHint(
            scope,
            CHATGPT_DEVICE_LOGIN,
            Redacted.make(JSON.stringify({ ...device, staged })),
            device.user_code,
          );
        }
        yield* vault.setWithHint(scope, CHATGPT_LOGIN, Redacted.make(staged.json), staged.hint);
        yield* vault.delete(scope, CHATGPT_DEVICE_LOGIN);
        return yield* real.settings(r);
      }).pipe(
        Effect.catch((e) =>
          e instanceof ProviderFailed
            ? Effect.andThen(
                vault.delete(Scope.installation(r.params.id), CHATGPT_DEVICE_LOGIN),
                Effect.fail(new Unprocessable({ message: e.message })),
              )
            : Effect.fail(e),
        ),
      ) as ReturnType<Poll>;
    return { ...real, pollChatgptLogin } as never;
  }),
).pipe(Layer.provide(SettingsLive)) as unknown as Layer.Layer<never, never, never>;

// Three wrong ways to run the sign-in, each wrong in one rule the review's round changed, and each
// answering every status the walk expects: one removes whatever sign-in is there when OpenAI says
// no; one writes the login and removes the sign-in whatever is there, as the Rust's does; one
// keeps a client gone from stopping the whole poll, its first ask to OpenAI and its view too.
// `sweeps/fixturesProviders.test.ts` runs `signIn.ts`'s tests over each: each fails those it names.

/** The real settings port over a vault `wrong` makes of the deployment's. */
const settingsOverVault = (wrong: (v: VaultShape) => VaultShape) =>
  SettingsLive.pipe(
    Layer.provide(Layer.effect(Vault, Effect.map(Vault, wrong))),
  ) as unknown as Layer.Layer<never, never, never>;

/** A refusal removes the sign-in it read, as the Rust's does, instead of ending it in place. */
export const forgetsOnRefusal = settingsOverVault((v) => ({
  ...v,
  setWithHintReplacing: (scope, name, value, hint, replaced) =>
    name === CHATGPT_DEVICE_LOGIN && replaced.name === CHATGPT_DEVICE_LOGIN
      ? v.deleteIf(scope, name, replaced.version)
      : v.setWithHintReplacing(scope, name, value, hint, replaced),
}));

/** A write over the sign-in that finds it changed gives up, without a second look. */
export const looksOnce = settingsOverVault((v) => {
  let missed = false;
  return {
    ...v,
    setWithHintReplacing: (scope, name, value, hint, replaced) =>
      Effect.map(v.setWithHintReplacing(scope, name, value, hint, replaced), (written) => {
        missed = !written;
        return written;
      }),
    get: (scope, name) =>
      name === CHATGPT_DEVICE_LOGIN && missed
        ? Effect.sync(() => {
            missed = false;
            return Option.none();
          })
        : v.get(scope, name),
  };
});

/** The login written, and the sign-in removed, whatever is there: the Rust's two writes. */
export const signsInWhateverIsThere = settingsOverVault((v) => ({
  ...v,
  setWithHintReplacing: (scope, name, value, hint, replaced) =>
    Effect.as(
      Effect.andThen(v.setWithHint(scope, name, value, hint), v.delete(scope, replaced.name)),
      true,
    ),
}));

/** A 429 to a poll is not yet, and nothing more: the client is not asked to wait longer. */
export const noSlowerOn429 = settingsOverProviders(
  Layer.effect(
    ModelProviders,
    Effect.map(ModelProviders, (real) =>
      ModelProviders.of({
        ...real,
        pollChatGpt: (device) =>
          Effect.map(real.pollChatGpt(device), (p) =>
            p._tag === "Pending" ? { ...p, limited: false } : p,
          ),
      }),
    ),
  ),
);

/** A poll a client gone cannot stop from its first ask to OpenAI on. */
export const holdsTheWholePoll = settingsOverProviders(
  Layer.effect(
    ModelProviders,
    Effect.map(ModelProviders, (real) =>
      ModelProviders.of({
        ...real,
        pollChatGpt: (device) => Effect.uninterruptible(real.pollChatGpt(device)),
      }),
    ),
  ),
);
