// What discovery reads to keep a workspace's installations and repositories true to GitHub: the
// App's installations, one installation, the installation a repository is in, an installation's
// repositories, one repository, and which of them have the config file. `installations`,
// `repositories`, `current_name` and `have_file` in `crates/github/src/app.rs` and `files.rs`,
// with a repository named by GitHub's numeric id instead of its name, so a rename between two
// reads cannot make one repository answer for another.
//
// Signed as the App (its JWT): `page`, `installation`, `installationOf`. As installation `I` (its
// token, minted through `App` and kept per installation for the layer's life, as `Tokens` keeps
// it): `repositories`, `repository`, `configured`.
//
// Worst case, in HTTP requests, each answered at once; a retry of a 5xx, a redirect hop, and a
// token mint (at most one per installation while its token lives) count too, and a caller bounds
// them all with `countRequests` or its own `RequestCount`:
//   page 1 · installation 1 · installationOf 1 · repository 1 (+1 mint)
//   repositories ≤ MAX_LISTING_PAGES = 50 (+1 mint) · configured ⌈n / CONFIG_PER_QUERY⌉ (+1 mint)
// An installation's whole read (`installation`, `repositories`, `configured` of all of them) is
// at most 1 + 50 + 100 + 1 = 152 for the largest installation it reads, 5,000 repositories.
import { RepoConfig, RepoName } from "@mergeloop/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { App, Tokens } from "../auth/Tokens.ts";
import { type GitHubError, GitHubFailed } from "../errors.ts";
import { Api, PER_PAGE } from "../http/Api.ts";
import * as J from "../wire/json.ts";

/** One installation of the App, as the App reads it. */
export interface InstallationInfo {
  readonly id: number;
  /** The account's login. */
  readonly account: string;
  /** `Organization` or `User`. */
  readonly accountType: string;
  readonly avatarUrl: string;
  /** GitHub suspended it: no token can be minted, so its repositories cannot be read. */
  readonly suspended: boolean;
}

/** A repository of an installation, as GitHub names it now. */
export interface ListedRepo {
  readonly repoId: number;
  /** GraphQL's id of it, which `configured` reads by. */
  readonly nodeId: string;
  readonly name: RepoName;
  readonly private: boolean;
}

/** A page of the App's installations, and whether it was the last. */
export interface InstallationPage {
  readonly installations: ReadonlyArray<InstallationInfo>;
  readonly last: boolean;
}

/** What `configured` found of each repository it was given, by repository id. */
export interface Configured {
  /** The default branch has a config file, at any of `RepoConfig.CONFIG_PATH_ALL`. */
  readonly withConfig: ReadonlySet<number>;
  /**
   * GitHub showed no repository for these: deleted, or gone from the installation, since they
   * were listed. The rest were shown, with or without the file.
   */
  readonly missing: ReadonlySet<number>;
}

/** The most pages of an installation's repositories read: 5,000. A longer listing fails. */
export const MAX_LISTING_PAGES = 50;

/** How many repositories one `configured` query asks about. The Rust's `PER_QUERY`. */
export const CONFIG_PER_QUERY = 50;

/** The paths, as GraphQL variables `$p0`, `$p1`, ...: `RepoConfig.CONFIG_PATH_ALL`, in order. */
const PATHS = RepoConfig.CONFIG_PATH_ALL.map(RepoConfig.configPathPath);

/** Which of the nodes have one of `PATHS` on their default branch. */
export const CONFIGURED = `query($ids: [ID!]!, ${PATHS.map((_, i) => `$p${i}: String!`).join(", ")}) { nodes(ids: $ids) { ... on Repository { databaseId defaultBranchRef { target { ... on Commit { ${PATHS.map((_, i) => `f${i}: file(path: $p${i}) { oid }`).join(" ")} } } } } } }`;

export class Installations extends Context.Service<
  Installations,
  {
    /** Page `page` (from 1) of the App's installations, 100 a page, suspended ones too. As the App. */
    readonly page: (page: number) => Effect.Effect<InstallationPage, GitHubError>;
    /** The installation, as the App reads it: `None` when GitHub answers 404. */
    readonly installation: (
      installationId: number,
    ) => Effect.Effect<Option.Option<InstallationInfo>, GitHubError>;
    /**
     * The installation of the App that has the repository, as the App reads it: `None` when
     * GitHub answers 404 (no installation of the App has it, or it is no repository).
     */
    readonly installationOf: (repoId: number) => Effect.Effect<Option.Option<number>, GitHubError>;
    /**
     * Every repository the installation has, as it reads them, or a failure: never part of them.
     * Each page must carry the same `total_count`, no repository may come twice, and the pages
     * must add up to it; at most `MAX_LISTING_PAGES` pages.
     */
    readonly repositories: (
      installationId: number,
    ) => Effect.Effect<ReadonlyArray<ListedRepo>, GitHubError>;
    /**
     * One repository, by id, as the installation reads it. `GitHubNotFound` on a 404. A public
     * repository answers whatever installation asks: this says nothing of which has it.
     */
    readonly repository: (
      installationId: number,
      repoId: number,
    ) => Effect.Effect<ListedRepo, GitHubError>;
    /** Which of `repos` have the config file on their default branch, as the installation reads. */
    readonly configured: (
      installationId: number,
      repos: ReadonlyArray<ListedRepo>,
    ) => Effect.Effect<Configured, GitHubError>;
  }
>()("@mergeloop/github/Installations") {
  static readonly layer: Layer.Layer<Installations, never, App | HttpClient.HttpClient> =
    Layer.effect(
      Installations,
      Effect.gen(function* () {
        const app = yield* App;
        const client = yield* HttpClient.HttpClient;
        const apis = new Map<number, Api["Service"]>();

        /** The installation's `Api`, its token kept for the layer's life. */
        const apiOf = (installationId: number) =>
          Effect.suspend(() => {
            const kept = apis.get(installationId);
            if (kept !== undefined) return Effect.succeed(kept);
            return Effect.gen(function* () {
              return yield* Api;
            }).pipe(
              Effect.provide(Api.layer.pipe(Layer.provide(Tokens.layerMemory(installationId)))),
              Effect.provideService(App, app),
              Effect.provideService(HttpClient.HttpClient, client),
              Effect.tap((api) => Effect.sync(() => apis.set(installationId, api))),
            );
          });

        return Installations.of({
          page: (page) =>
            Effect.gen(function* () {
              const path = `/app/installations?per_page=${PER_PAGE}&page=${page}`;
              const body = yield* app.get(path);
              const rows = J.arr(body);
              if (rows === undefined) {
                return yield* new GitHubFailed({ reason: "GET /app/installations: not a list" });
              }
              const installations: Array<InstallationInfo> = [];
              for (const row of rows) installations.push(yield* installationInfo(row));
              return { installations, last: rows.length < PER_PAGE };
            }),
          installation: (installationId) =>
            app.get(`/app/installations/${installationId}`).pipe(
              Effect.flatMap(installationInfo),
              Effect.flatMap((info) =>
                info.id === installationId
                  ? Effect.succeed(Option.some(info))
                  : Effect.fail(
                      new GitHubFailed({
                        reason: `GET /app/installations/${installationId}: answered ${info.id}`,
                      }),
                    ),
              ),
              Effect.catchTag("GitHubNotFound", () => Effect.succeed(Option.none())),
            ),
          installationOf: (repoId) =>
            app.get(`/repositories/${repoId}/installation`).pipe(
              Effect.flatMap((body) => {
                const id = J.u64(J.at(body, "id"));
                return id === undefined || id === 0
                  ? Effect.fail(
                      new GitHubFailed({
                        reason: `GET /repositories/${repoId}/installation: no id`,
                      }),
                    )
                  : Effect.succeed(Option.some(id));
              }),
              Effect.catchTag("GitHubNotFound", () => Effect.succeed(Option.none())),
            ),
          repositories: (installationId) =>
            Effect.flatMap(apiOf(installationId), (api) => listing(api)),
          repository: (installationId, repoId) =>
            Effect.gen(function* () {
              const api = yield* apiOf(installationId);
              const what = `GET /repositories/${repoId}`;
              const repo = yield* listedRepo(
                what,
                yield* api.rest("GET", `/repositories/${repoId}`),
              );
              if (repo.repoId !== repoId) {
                return yield* new GitHubFailed({ reason: `${what}: answered ${repo.repoId}` });
              }
              return repo;
            }),
          configured: (installationId, repos) =>
            Effect.flatMap(apiOf(installationId), (api) => configured(api, repos)),
        });
      }),
    );
}

const installationInfo = (row: J.Json): Effect.Effect<InstallationInfo, GitHubFailed> => {
  const id = J.u64(J.at(row, "id"));
  const account = J.str(J.at(row, "account", "login"));
  const accountType = J.str(J.at(row, "account", "type"));
  if (id === undefined || id === 0 || account === undefined || accountType === undefined) {
    return Effect.fail(new GitHubFailed({ reason: "an installation without its id or account" }));
  }
  return Effect.succeed({
    id,
    account,
    accountType,
    avatarUrl: J.str(J.at(row, "account", "avatar_url")) ?? "",
    suspended: !J.isNull(J.at(row, "suspended_at")),
  });
};

/** A repository as REST answers it. A name that is none GitHub could have fails the read. */
const listedRepo = (what: string, row: J.Json): Effect.Effect<ListedRepo, GitHubFailed> => {
  const repoId = J.u64(J.at(row, "id"));
  const nodeId = J.str(J.at(row, "node_id"));
  const name = Option.flatMap(
    Option.fromUndefinedOr(J.str(J.at(row, "full_name"))),
    RepoName.parse,
  );
  const isPrivate = J.bool(J.at(row, "private"));
  if (
    repoId === undefined ||
    repoId === 0 ||
    nodeId === undefined ||
    nodeId === "" ||
    Option.isNone(name) ||
    isPrivate === undefined
  ) {
    return Effect.fail(new GitHubFailed({ reason: `${what}: a repository without its fields` }));
  }
  return Effect.succeed({ repoId, nodeId, name: name.value, private: isPrivate });
};

/** All of `GET /installation/repositories`, checked whole. */
const listing = (api: Api["Service"]) =>
  Effect.gen(function* () {
    const all: Array<ListedRepo> = [];
    const ids = new Set<number>();
    let total: number | undefined;
    for (let page = 1; ; page++) {
      const what = "GET /installation/repositories";
      const body = yield* api.rest(
        "GET",
        `/installation/repositories?per_page=${PER_PAGE}&page=${page}`,
      );
      const count = J.u64(J.at(body, "total_count"));
      const rows = J.arr(J.at(body, "repositories"));
      if (count === undefined || rows === undefined) {
        return yield* new GitHubFailed({ reason: `${what}: no \`total_count\` or repositories` });
      }
      // The listing changed under the pages: one may have shifted past another.
      if (total !== undefined && count !== total) {
        return yield* new GitHubFailed({ reason: `${what}: the total changed while paging` });
      }
      total = count;
      for (const row of rows) {
        const repo = yield* listedRepo(what, row);
        if (ids.has(repo.repoId)) {
          return yield* new GitHubFailed({ reason: `${what}: repository ${repo.repoId} twice` });
        }
        ids.add(repo.repoId);
        all.push(repo);
      }
      if (all.length === total) return all;
      if (all.length > total || rows.length < PER_PAGE) {
        return yield* new GitHubFailed({
          reason: `${what}: ${all.length} repositories of ${total}`,
        });
      }
      if (page >= MAX_LISTING_PAGES) {
        return yield* new GitHubFailed({
          reason: `${what}: more than ${MAX_LISTING_PAGES} pages`,
        });
      }
    }
  });

/** `have_file` for every config path at once, by node id, `CONFIG_PER_QUERY` a query. */
const configured = (api: Api["Service"], repos: ReadonlyArray<ListedRepo>) =>
  Effect.gen(function* () {
    const withConfig = new Set<number>();
    const missing = new Set<number>();
    const paths = Object.fromEntries(PATHS.map((p, i) => [`p${i}`, p]));
    for (let start = 0; start < repos.length; start += CONFIG_PER_QUERY) {
      const chunk = repos.slice(start, start + CONFIG_PER_QUERY);
      const data = yield* api.graphqlMissingOk("configured", CONFIGURED, {
        ids: chunk.map((r) => r.nodeId),
        ...paths,
      });
      const nodes = J.arr(J.at(data, "nodes"));
      if (nodes === undefined || nodes.length !== chunk.length) {
        return yield* new GitHubFailed({ reason: "GraphQL configured: not a node per id" });
      }
      for (const [i, repo] of chunk.entries()) {
        const node = nodes[i];
        if (J.isNull(node)) {
          missing.add(repo.repoId);
          continue;
        }
        if (J.u64(J.at(node, "databaseId")) !== repo.repoId) {
          return yield* new GitHubFailed({
            reason: `GraphQL configured: node of ${repo.repoId} answered for another`,
          });
        }
        const target = J.at(node, "defaultBranchRef", "target");
        // An empty repository has no default branch: it has no file.
        if (PATHS.some((_, p) => J.obj(J.at(target, `f${p}`)) !== undefined)) {
          withConfig.add(repo.repoId);
        }
      }
    }
    return { withConfig, missing } satisfies Configured;
  });
