// What GitHub says of a user's token: `AsUser`'s reads and `user_installation_repos` in
// `crates/github/src/setup.rs`. A 401 is `GitHubRevoked`; a used up rate limit
// `GitHubRateLimited`, which the transport raises; any other 403 `GitHubForbidden`.
//
// Differs on purpose from the Rust:
// - A list is read to `MAX_REST_PAGES` pages at most; a longer one fails, never cut short. It
//   ends at its `total_count` too, so 5,000 items take 50 pages, not a 51st that fails.
// - A repo whose owner or name GitHub could not have, as `..`, is no repo: false, unasked. The
//   Rust pastes the name into the path, where `/repos/../x` reads `/x`.
// - Sent once, as the Rust's: no retry of a 5xx. A person waits on these.
import { RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import { GitHubFailed } from "../errors.ts";
import { MAX_REST_PAGES } from "../http/paging.ts";
import { githubRequest, isSuccess, jsonOf, type Sent, sendText } from "../http/transport.ts";
import * as J from "../wire/json.ts";
import {
  GitHubForbidden,
  GitHubRevoked,
  MAX_INSTALLATION_PAGES,
  TooManyInstallations,
  type UserError,
} from "./errors.ts";
import { withUserTimeout } from "./timeout.ts";

/** A REST list's page size. */
const PER_PAGE = 100;

/** A GET as the user: 401 `GitHubRevoked`, a 403 or 429 that is no rate limit `GitHubForbidden`. */
const get = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  path: string,
): Effect.Effect<Sent<J.Json>, UserError> =>
  Effect.gen(function* () {
    const what = `GET ${path}`;
    const sent = yield* sendText(client, what, Effect.succeed(githubRequest("GET", path, token)), {
      retries: false,
    }).pipe(withUserTimeout(what));
    if (sent.status === 401) return yield* new GitHubRevoked();
    if (sent.status === 403 || sent.status === 429) {
      return yield* new GitHubForbidden({ status: sent.status, body: sent.body });
    }
    return yield* jsonOf(what, sent);
  });

/** `error_for_status`: a 2xx's body, or the call failed with its status. */
const ok = (path: string, sent: Sent<J.Json>): Effect.Effect<J.Json, GitHubFailed> =>
  isSuccess(sent.status)
    ? Effect.succeed(sent.body)
    : Effect.fail(new GitHubFailed({ reason: `GET ${path}: ${sent.status}` }));

/** A user as `/user` names them. */
export interface GitHubUser {
  readonly login: string;
  readonly avatarUrl: string;
  /** GitHub's id of the user, which no rename changes; none where GitHub gave none. */
  readonly id: number | undefined;
}

/** The token's user. `GitHubForbidden` for a token of no user, as an App's installation token. */
export const user = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
): Effect.Effect<GitHubUser, UserError> =>
  Effect.gen(function* () {
    const body = yield* ok("/user", yield* get(client, token, "/user"));
    const login = J.str(J.at(body, "login"));
    const avatarUrl = J.str(J.at(body, "avatar_url"));
    if (login === undefined || avatarUrl === undefined) {
      return yield* new GitHubFailed({ reason: "GET /user: no login or avatar_url" });
    }
    return { login, avatarUrl, id: J.u64(J.at(body, "id")) };
  });

/** An installation of the App that the user can access: a workspace. */
export interface UserInstallation {
  readonly id: number;
  readonly account: string;
  /** `Organization` or `User`: `User` when GitHub says nothing. */
  readonly accountType: string;
  readonly avatarUrl: string;
}

/**
 * Every item under `key` of a page-numbered list, until a page shorter than 100, or as many as
 * the list's `total_count` says, where it says: a list of exactly a page's multiple ends without
 * asking for the empty page after it, which would be one past `MAX_REST_PAGES` at the most.
 */
export const pages = <E = GitHubFailed>(
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  path: string,
  key: string,
  bound: { readonly pages: number; readonly past: () => E } = {
    pages: MAX_REST_PAGES,
    past: () =>
      new GitHubFailed({
        reason: `GET ${path}: more than ${MAX_REST_PAGES} pages of ${key}`,
      }) as E,
  },
): Effect.Effect<Array<J.Json>, UserError | E> =>
  Effect.gen(function* () {
    const all: Array<J.Json> = [];
    for (let page = 1; ; page++) {
      if (page > bound.pages) return yield* Effect.fail(bound.past());
      const url = `${path}?per_page=${PER_PAGE}&page=${page}`;
      const body = yield* ok(url, yield* get(client, token, url));
      const batch = J.arr(J.at(body, key)) ?? [];
      all.push(...batch);
      const total = J.u64(J.at(body, "total_count"));
      // More than one read takes, said by the first page: no more pages are asked for.
      if (total !== undefined && total > bound.pages * PER_PAGE) {
        return yield* Effect.fail(bound.past());
      }
      if (batch.length < PER_PAGE || (total !== undefined && all.length >= total)) return all;
    }
  });

/** The installations of this App that the user can access: their workspaces. */
export const installations = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
): Effect.Effect<Array<UserInstallation>, UserError | TooManyInstallations> =>
  Effect.map(
    pages(client, token, "/user/installations", "installations", {
      pages: MAX_INSTALLATION_PAGES,
      past: () => new TooManyInstallations(),
    }),
    (items) =>
      items.flatMap((i): Array<UserInstallation> => {
        const id = J.u64(J.at(i, "id"));
        const account = J.str(J.at(i, "account", "login"));
        if (id === undefined || account === undefined) return [];
        return [
          {
            id,
            account,
            accountType: J.str(J.at(i, "account", "type")) ?? "User",
            avatarUrl: J.str(J.at(i, "account", "avatar_url")) ?? "",
          },
        ];
      }),
  );

/**
 * The repos of installation `id` that the user can read, as `owner/name` with the id GitHub lists
 * for each: those they own,
 * collaborate on, or reach through their organization.
 */
export const installationRepos = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  id: number,
): Effect.Effect<
  Array<{ readonly name: string; readonly repoId: number | undefined }>,
  UserError
> =>
  Effect.map(
    pages(client, token, `/user/installations/${id}/repositories`, "repositories"),
    (items) =>
      items.flatMap((r) => {
        const name = J.str(J.at(r, "full_name"));
        return name === undefined ? [] : [{ name, repoId: J.u64(J.at(r, "id")) }];
      }),
  );

/**
 * Whether GitHub takes the token, of any kind: `/rate_limit` answers every token and costs none
 * of its rate limit. A 401 is no; another refusal fails.
 */
export const tokenWorks = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
): Effect.Effect<boolean, UserError> =>
  get(client, token, "/rate_limit").pipe(
    Effect.flatMap((sent) => ok("/rate_limit", sent)),
    Effect.as(true),
    Effect.catchTag("GitHubRevoked", () => Effect.succeed(false)),
  );

/** A name segment GitHub could give an owner or a repo: never `.` or `..`, nothing to escape. */
const SEGMENT = /^[A-Za-z0-9._-]+$/;
const segmentOk = (s: string) => SEGMENT.test(s) && s !== "." && s !== "..";

/** `/repos/{owner}/{name}`, or `undefined` for a name GitHub could not have. */
export const repoPath = (repo: RepoName): string | undefined =>
  segmentOk(repo.owner) && segmentOk(repo.name) ? `/repos/${repo.owner}/${repo.name}` : undefined;

/** `/repos/{repo}` as the token sees it: `undefined` for a 404, which a private repo it cannot read gives. */
const repoAsSeen = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  repo: RepoName,
): Effect.Effect<J.Json | undefined, UserError> =>
  Effect.gen(function* () {
    const path = repoPath(repo);
    if (path === undefined) return undefined;
    const sent = yield* get(client, token, path);
    if (sent.status === 404) return undefined;
    return yield* ok(path, sent);
  });

/** Whether the token can read `repo`. */
export const canRead = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  repo: RepoName,
): Effect.Effect<boolean, UserError> =>
  Effect.map(repoAsSeen(client, token, repo), (r) => r !== undefined);

const hasPermission = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  repo: RepoName,
  permission: "push" | "admin",
): Effect.Effect<boolean, UserError> =>
  Effect.map(
    repoAsSeen(client, token, repo),
    (r) => J.at(r ?? null, "permissions", permission) === true,
  );

/** Whether the token's user may push to the repo. An installation token names no user: no. */
export const canWrite = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  repo: RepoName,
): Effect.Effect<boolean, UserError> => hasPermission(client, token, repo, "push");

/** A repo as GitHub names it to a token now: its id, its name today, and whether they administer it. */
export interface RepoAsSeen {
  readonly repoId: number;
  readonly name: RepoName;
  readonly admin: boolean;
}

/**
 * `repo` as the token sees it now, followed where GitHub redirects an old name: `None` for one it
 * cannot read. Its id is which repository it is; the name only where to look.
 */
export const seenAs = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  repo: RepoName,
): Effect.Effect<Option.Option<RepoAsSeen>, UserError> =>
  Effect.gen(function* () {
    const r = yield* repoAsSeen(client, token, repo);
    if (r === undefined) return Option.none();
    const repoId = J.u64(J.at(r, "id"));
    const name = Option.flatMap(
      Option.fromUndefinedOr(J.str(J.at(r, "full_name"))),
      RepoName.parse,
    );
    if (repoId === undefined || Option.isNone(name)) {
      return yield* new GitHubFailed({ reason: `GET ${repoPath(repo)}: no id or name` });
    }
    return Option.some({
      repoId,
      name: name.value,
      admin: J.at(r, "permissions", "admin") === true,
    });
  });

/** Whether the token's user administers the repo. */
export const canAdmin = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  repo: RepoName,
): Effect.Effect<boolean, UserError> => hasPermission(client, token, repo, "admin");
