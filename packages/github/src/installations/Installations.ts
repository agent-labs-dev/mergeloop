// What discovery reads to keep a workspace's installations and repositories true to GitHub: the
// App's installations, one installation, the installation a repository is in, an installation's
// repositories, one repository, and which of them have the config file. Only calls GitHub
// documents and the Rust already makes (`crates/github/src`):
//
//   page            GET /app/installations?per_page&page     as the App    `App::installations`
//   installation    GET /app/installations/{id}              as the App    documented ("Get an
//                                    installation for the authenticated app"); the Rust lists them
//   installationOf  GET /repos/{owner}/{repo}/installation   as the App    `App::installation_for`
//   repositories    GET /installation/repositories?per_page&page  as I     `Installation::repositories`
//   repository      GET /repos/{owner}/{repo}                as I          `Installation::current_name`
//   configured      POST /graphql, `nodes(ids:)` with `file(path:)`  as I  `have_file`, by node id
//   (a token)       POST /app/installations/{id}/access_tokens  as the App `Installation::token`
//
// A repository is named by its name: the caller has it from a row, or a listing. GitHub answers
// an old name with a redirect to `/repositories/{id}`, which the transport follows with the token
// on GitHub's API host, as the Rust's `current_name` does. The answer carries the repository's
// id, which the caller checks against the one it meant.
//
// Worst case, in HTTP requests, each answered at once; a retry of a 5xx (5 attempts a call), a
// redirect hop (5 at most), and a token mint (at most one per installation while its token
// lives) count too, and a caller bounds them all with its own `RequestCount`:
//   page 1 · installation 1 · installationOf 1 · repository 1 (+1 hop for a rename) (+1 mint)
//   repositories ≤ maxListingPages (+1 mint) · configured ⌈n / configPerQuery⌉ (+1 mint)
// With the defaults, an installation's whole read is at most 1 + 1 + 50 + 100 = 152 for the
// largest installation it reads, 5,000 repositories, when each call is answered at once; 760 if
// every call took its five attempts. A larger installation is `TooLarge`, said at the first page.
import { RepoConfig, RepoName } from "@mergeloop/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { App, Tokens } from "../auth/Tokens.ts";
import { type GitHubError, GitHubFailed, GitHubNotFound } from "../errors.ts";
import { Api, graphqlBody } from "../http/Api.ts";
import { isSuccess } from "../http/transport.ts";
import { repoPath } from "../user/asUser.ts";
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

/** An installation's repositories: all of them, or too many for one read to take. */
export type RepoListing =
  /** Every repository, read whole, and how many pages that took. */
  | {
      readonly _tag: "Listed";
      readonly repos: ReadonlyArray<ListedRepo>;
      readonly pages: number;
    }
  /** More than `perPage × maxListingPages`: nothing of it was read but its size. */
  | { readonly _tag: "TooLarge"; readonly total: number };

/** What `configured` found of each repository it was given, by repository id. */
export interface Configured {
  /** The default branch has a config file, at any of `RepoConfig.CONFIG_PATH_ALL`. */
  readonly withConfig: ReadonlySet<number>;
  /**
   * GitHub said of these `NOT_FOUND`: deleted, or gone from the installation, since they were
   * listed.
   */
  readonly missing: ReadonlySet<number>;
  /**
   * GitHub would not show these (an error on the node: forbidden, SAML, a DMCA takedown; or a
   * null node it says nothing of): whether they have the file is not known. The rest were shown,
   * with or without it.
   */
  readonly unreadable: ReadonlySet<number>;
}

/** The sizes a read uses: GitHub's in production; small, to cross them, in a test. */
export interface InstallationsOptions {
  /** Repositories, or installations, a REST page asks for. GitHub's most is 100. */
  readonly perPage: number;
  /** The most pages of an installation's repositories one read takes. */
  readonly maxListingPages: number;
  /** How many repositories one `configured` query asks about. The Rust's `PER_QUERY`. */
  readonly configPerQuery: number;
  /** Installations a page of the App's asks for. */
  readonly appPerPage: number;
  /**
   * Each installation's tokens, where they are kept beyond this layer: by default, its own,
   * minted on its first call and kept for the layer's life.
   */
  readonly tokens?: (installationId: number) => Effect.Effect<Tokens["Service"]>;
}

/** The most pages of an installation's repositories read: 5,000 repositories. */
export const MAX_LISTING_PAGES = 50;

/** How many repositories one `configured` query asks about. The Rust's `PER_QUERY`. */
export const CONFIG_PER_QUERY = 50;

export const DEFAULTS: InstallationsOptions = {
  perPage: 100,
  maxListingPages: MAX_LISTING_PAGES,
  configPerQuery: CONFIG_PER_QUERY,
  appPerPage: 100,
};

/** The paths, as GraphQL variables `$p0`, `$p1`, ...: `RepoConfig.CONFIG_PATH_ALL`, in order. */
const PATHS = RepoConfig.CONFIG_PATH_ALL.map(RepoConfig.configPathPath);

/** Which of the nodes have one of `PATHS` on their default branch. */
export const CONFIGURED = `query($ids: [ID!]!, ${PATHS.map((_, i) => `$p${i}: String!`).join(", ")}) { nodes(ids: $ids) { ... on Repository { databaseId defaultBranchRef { target { ... on Commit { ${PATHS.map((_, i) => `f${i}: file(path: $p${i}) { oid }`).join(" ")} } } } } } }`;

export class Installations extends Context.Service<
  Installations,
  {
    /** The App the reads sign as: its id. */
    readonly appId: number;
    /** Page `page` (from 1) of the App's installations, suspended ones too. As the App. */
    readonly page: (page: number) => Effect.Effect<InstallationPage, GitHubError>;
    /** The installation, as the App reads it: `None` when GitHub answers 404. */
    readonly installation: (
      installationId: number,
    ) => Effect.Effect<Option.Option<InstallationInfo>, GitHubError>;
    /**
     * The installation of the App that has the repository GitHub calls `name` (or called it,
     * following its redirect), as the App reads it, account and all: `None` when GitHub answers
     * 404.
     */
    readonly installationOf: (
      name: RepoName,
    ) => Effect.Effect<Option.Option<InstallationInfo>, GitHubError>;
    /**
     * Every repository the installation has, as it reads them, or a failure: never part of them.
     * Each page must carry the same `total_count`, no repository may come twice, and the pages
     * must add up to it. More than `perPage × maxListingPages` is `TooLarge`.
     */
    readonly repositories: (installationId: number) => Effect.Effect<RepoListing, GitHubError>;
    /**
     * The repository GitHub calls `name` (or called it), as the installation reads it.
     * `GitHubNotFound` on a 404. A public repository answers whatever installation asks: this says
     * nothing of which has it. Its id is GitHub's: the caller checks it is the one it meant.
     */
    readonly repository: (
      installationId: number,
      name: RepoName,
    ) => Effect.Effect<ListedRepo, GitHubError>;
    /** Which of `repos` have the config file on their default branch, as the installation reads. */
    readonly configured: (
      installationId: number,
      repos: ReadonlyArray<ListedRepo>,
    ) => Effect.Effect<Configured, GitHubError>;
  }
>()("@mergeloop/github/Installations") {
  /** With GitHub's sizes. */
  static readonly layer: Layer.Layer<Installations, never, App | HttpClient.HttpClient> =
    Installations.layerWith(DEFAULTS);

  /** With `options`' sizes. */
  static layerWith(
    options: InstallationsOptions,
  ): Layer.Layer<Installations, never, App | HttpClient.HttpClient> {
    return Layer.effect(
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
              // Built here, for this installation: `local`, so an `Api` an enclosing scope built
              // for another installation's token is never taken for this one's.
              Effect.provide(
                Api.layer.pipe(
                  Layer.provide(
                    options.tokens === undefined
                      ? Tokens.layerMemory(installationId)
                      : Layer.effect(Tokens, options.tokens(installationId)),
                  ),
                ),
                { local: true },
              ),
              Effect.provideService(App, app),
              Effect.provideService(HttpClient.HttpClient, client),
              Effect.tap((api) => Effect.sync(() => apis.set(installationId, api))),
            );
          });

        const pathOf = (name: RepoName): Effect.Effect<string, GitHubError> => {
          const path = repoPath(name);
          return path === undefined
            ? Effect.fail(new GitHubNotFound({ what: `repo ${name.toString()}` }))
            : Effect.succeed(path);
        };

        return Installations.of({
          appId: app.appId,
          page: (page) =>
            Effect.gen(function* () {
              const path = `/app/installations?per_page=${options.appPerPage}&page=${page}`;
              const body = yield* app.get(path);
              const rows = J.arr(body);
              if (rows === undefined) {
                return yield* new GitHubFailed({ reason: "GET /app/installations: not a list" });
              }
              const installations: Array<InstallationInfo> = [];
              for (const row of rows) installations.push(yield* installationInfo(row));
              return { installations, last: rows.length < options.appPerPage };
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
          installationOf: (name) =>
            Effect.gen(function* () {
              const body = yield* app.get(`${yield* pathOf(name)}/installation`);
              return Option.some(yield* installationInfo(body));
            }).pipe(Effect.catchTag("GitHubNotFound", () => Effect.succeed(Option.none()))),
          repositories: (installationId) =>
            Effect.flatMap(apiOf(installationId), (api) => listing(api, options)),
          repository: (installationId, name) =>
            Effect.gen(function* () {
              const path = yield* pathOf(name);
              const api = yield* apiOf(installationId);
              return yield* listedRepo("GET /repos/{repo}", yield* api.rest("GET", path));
            }),
          configured: (installationId, repos) =>
            repos.length === 0
              ? Effect.succeed({ withConfig: new Set(), missing: new Set(), unreadable: new Set() })
              : Effect.flatMap(apiOf(installationId), (api) => configured(api, repos, options)),
        });
      }),
    );
  }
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
const listing = (api: Api["Service"], options: InstallationsOptions) =>
  Effect.gen(function* () {
    const what = "GET /installation/repositories";
    const all: Array<ListedRepo> = [];
    const ids = new Set<number>();
    const names = new Set<string>();
    let total: number | undefined;
    for (let page = 1; ; page++) {
      const body = yield* api.rest(
        "GET",
        `/installation/repositories?per_page=${options.perPage}&page=${page}`,
      );
      const count = J.u64(J.at(body, "total_count"));
      const rows = J.arr(J.at(body, "repositories"));
      if (count === undefined || rows === undefined) {
        return yield* new GitHubFailed({ reason: `${what}: no \`total_count\` or repositories` });
      }
      if (count > options.perPage * options.maxListingPages) {
        return { _tag: "TooLarge", total: count } satisfies RepoListing;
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
        // Two repositories under one name: they swapped names between two pages.
        const name = repo.name.toString();
        if (names.has(name)) {
          return yield* new GitHubFailed({ reason: `${what}: the name ${name} twice` });
        }
        ids.add(repo.repoId);
        names.add(name);
        all.push(repo);
      }
      if (all.length === total)
        return { _tag: "Listed", repos: all, pages: page } satisfies RepoListing;
      if (all.length > total || rows.length < options.perPage) {
        return yield* new GitHubFailed({
          reason: `${what}: ${all.length} repositories of ${total}`,
        });
      }
      if (page >= options.maxListingPages) {
        return yield* new GitHubFailed({ reason: `${what}: more than its pages` });
      }
    }
  });

/** The node an error names, as `["nodes", 3]`, or `undefined`. */
const nodeOf = (error: J.Json): number | undefined => {
  const path = J.arr(J.at(error, "path"));
  return path !== undefined && path.length >= 2 && path[0] === "nodes" ? J.u64(path[1]) : undefined;
};

/**
 * `have_file` for every config path at once, by node id, `configPerQuery` a query. An error on a
 * node makes that node unreadable (or missing, for `NOT_FOUND`); an error on none fails the query.
 */
const configured = (
  api: Api["Service"],
  repos: ReadonlyArray<ListedRepo>,
  options: InstallationsOptions,
) =>
  Effect.gen(function* () {
    const withConfig = new Set<number>();
    const missing = new Set<number>();
    const unreadable = new Set<number>();
    const paths = Object.fromEntries(PATHS.map((p, i) => [`p${i}`, p]));
    const what = "GraphQL configured";
    for (let start = 0; start < repos.length; start += options.configPerQuery) {
      const chunk = repos.slice(start, start + options.configPerQuery);
      const res = yield* api.request(
        "POST",
        "/graphql",
        graphqlBody(CONFIGURED, { ids: chunk.map((r) => r.nodeId), ...paths }),
        { retries: true },
      );
      if (!isSuccess(res.status)) {
        return yield* new GitHubFailed({ reason: `${what}: ${res.status}` });
      }
      const failedNodes = new Map<number, string>();
      for (const error of J.arr(J.at(res.body, "errors")) ?? []) {
        const i = nodeOf(error);
        if (i === undefined || i >= chunk.length) {
          return yield* new GitHubFailed({ reason: `${what}: ${J.show(error)}` });
        }
        failedNodes.set(i, J.str(J.at(error, "type")) ?? "");
      }
      const nodes = J.arr(J.at(res.body, "data", "nodes"));
      if (nodes === undefined || nodes.length !== chunk.length) {
        return yield* new GitHubFailed({ reason: `${what}: not a node per id` });
      }
      for (const [i, repo] of chunk.entries()) {
        const node = nodes[i];
        const error = failedNodes.get(i);
        if (J.isNull(node)) {
          // `NOT_FOUND`: gone since it was listed. Any other error, or none (a node GitHub will
          // not resolve, and says nothing of): whether it has the file is not known.
          if (error === "NOT_FOUND") missing.add(repo.repoId);
          else unreadable.add(repo.repoId);
          continue;
        }
        if (J.u64(J.at(node, "databaseId")) !== repo.repoId) {
          return yield* new GitHubFailed({
            reason: `${what}: node of ${repo.repoId} answered for another`,
          });
        }
        if (error !== undefined) {
          unreadable.add(repo.repoId);
          continue;
        }
        const target = J.at(node, "defaultBranchRef", "target");
        // An empty repository has no default branch: it has no file.
        if (PATHS.some((_, p) => J.obj(J.at(target, `f${p}`)) !== undefined)) {
          withConfig.add(repo.repoId);
        }
      }
    }
    return { withConfig, missing, unreadable } satisfies Configured;
  });
