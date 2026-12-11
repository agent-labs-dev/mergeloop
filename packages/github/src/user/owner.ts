// Who owns an installation's account, as GitHub says it now: the reads the owner rule of a
// workspace-wide write makes. None is in the Rust, which lets any member write.
//
// - `installationOfUser`, as the user: `GET /user/installations`, the App's installations the
//   user can reach, each with its account (id, login, type) and whether the installation has
//   granted the App `members` (read or write), which only an organization's owners can grant, and
//   only the App's owner can take away.
// - `installationAccess`, as the App: `GET /app/installations/{id}`, the same installation read
//   with the App's credential instead: the rule's other source, one switch away.
// - `userId`, as the user: `GET /user`, the token's user's id.
// - `orgMembership`, as the user: `GET /user/memberships/orgs/{org}`, the user's own membership,
//   which a user token can read only where the installation granted `members`. 404 is none.
//
// A login is only where to ask: a renamed account's old login may be another's by the next read.
// Every answer is tied to the installation's account by id, in the answer itself: the
// installation by the id asked for; the membership by its `organization.id`, the account's; the
// user by the id the owner rule compares with the account's. An id that differs, or does not read
// as one, fails.
//
// Each is one request (`ask`) to GitHub's API, carrying the credential: sent once, its answer at
// most `OWNER_BYTES` and within `USER_CALL_TIMEOUT_MS`. Any 3xx fails it, and `fetch` is told to
// follow none (`redirect: "manual"`), so the answer read is the one that request got: there is no
// other origin for it to come from, and nothing to check it against. Anything else is GitHub
// failing to say.
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import type * as Redacted from "effect/Redacted";
import { type GitHubError, GitHubFailed } from "../errors.ts";
import { segment } from "../http/paths.ts";
import { githubRequest, isSuccess, type Sent, sendText } from "../http/transport.ts";
import * as J from "../wire/json.ts";
import {
  GitHubForbidden,
  GitHubRevoked,
  MAX_INSTALLATION_PAGES,
  TooManyInstallations,
  type UserError,
} from "./errors.ts";
import { withUserTimeout } from "./timeout.ts";

/** The most of an answer these reads hold: each is a small object, a few KiB. */
export const OWNER_BYTES = 64 * 1024;

/** An installation's account, and whether the App may read its members there. */
export interface InstallationAccess {
  readonly id: number;
  readonly accountId: number;
  readonly accountLogin: string;
  readonly accountType: "Organization" | "User";
  /** GitHub lists `members` among the installation's permissions: its owners approved it. */
  readonly members: boolean;
}

/** One answer of GitHub's API to `path`, on the request that carried `credential`: else failing. */
const ask = (
  client: HttpClient.HttpClient,
  credential: Effect.Effect<Redacted.Redacted<string>>,
  path: string,
  maxBytes = OWNER_BYTES,
): Effect.Effect<Sent<string>, GitHubError> => {
  const what = `GET ${path}`;
  return sendText(
    client,
    what,
    Effect.map(credential, (t) => githubRequest("GET", path, t)),
    { retries: false, redirects: false, maxBytes },
  ).pipe(withUserTimeout(what));
};

/** `row` read as an installation of id `id` as GitHub sends one, else `undefined`. */
const accessOf = (row: J.Json, id: number): InstallationAccess | undefined => {
  const answered = J.u64(J.at(row, "id"));
  const accountId = J.u64(J.at(row, "account", "id"));
  const accountLogin = J.str(J.at(row, "account", "login"));
  const accountType = J.str(J.at(row, "account", "type"));
  const permissions = J.obj(J.at(row, "permissions"));
  // `J.at` reads an explicit `null` as a missing key: whether `members` is listed is asked of the
  // object itself. Listed, it is one of GitHub's two levels, or the answer does not read.
  const listed = permissions !== undefined && Object.hasOwn(permissions, "members");
  const members = listed ? permissions.members : undefined;
  if (
    answered !== id ||
    accountId === undefined ||
    accountId === 0 ||
    accountLogin === undefined ||
    segment(accountLogin) === undefined ||
    (accountType !== "Organization" && accountType !== "User") ||
    permissions === undefined ||
    (listed && members !== "read" && members !== "write")
  ) {
    return undefined;
  }
  return { id, accountId, accountLogin, accountType, members: listed };
};

/** A page of the user's installations: 100, at most `PAGE_BYTES` (each is about 2 KiB). */
const PER_PAGE = 100;
export const PAGE_BYTES = 1024 * 1024;

/** What the user's own listing of the App's installations says of one of them. */
export type Listed =
  /** Listed, with its account and permissions as GitHub sends them. */
  | { readonly _tag: "Found"; readonly access: InstallationAccess }
  /** The whole list read, every page GitHub's `total_count` promised, and it not in it. */
  | { readonly _tag: "NotListed" }
  /**
   * Not in it, and GitHub said the list leaves out organizations whose SAML single sign-on the
   * token is not authorized for (`X-GitHub-SSO: partial-results`): it may be one of those.
   */
  | { readonly _tag: "SsoPartial" };

/**
 * Installation `id` as the user's own token lists it (`GET /user/installations`, the App's
 * installations the user can reach), with its account and permissions. Each page one request on
 * the user's own rate limit, sent once, never redirected; paged until it is found or every page
 * `total_count` promised is read. More than `MAX_INSTALLATION_PAGES` pages, as the first page's
 * count shows: `TooManyInstallations`, asking no further. A page without its count, or short of
 * it before the end, is GitHub failing, never "not listed". A 401 is the token gone; a 403
 * GitHub refusing; anything unreadable, GitHub failing.
 */
export const installationOfUser = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  id: number,
): Effect.Effect<Listed, UserError | TooManyInstallations> =>
  Effect.gen(function* () {
    let seen = 0;
    let partial = false;
    for (let page = 1; ; page++) {
      const path = `/user/installations?per_page=${PER_PAGE}&page=${page}`;
      const what = `GET ${path}`;
      const sent = yield* ask(client, Effect.succeed(token), path, PAGE_BYTES);
      if (!isSuccess(sent.status)) return yield* refusal(what, sent);
      const sso = (sent.headers["x-github-sso"] ?? "").trim().toLowerCase();
      if (sso.startsWith("partial-results")) partial = true;
      const body = yield* json(what, sent);
      const rows = J.arr(J.at(body, "installations"));
      const total = J.u64(J.at(body, "total_count"));
      if (rows === undefined || total === undefined) {
        return yield* new GitHubFailed({
          reason: `${what}: no installations as GitHub lists them`,
        });
      }
      if (total > MAX_INSTALLATION_PAGES * PER_PAGE) return yield* new TooManyInstallations();
      // Each row is matched by its id: one whose id does not read could be this installation.
      if (rows.some((r) => !J.u64(J.at(r, "id")))) {
        return yield* new GitHubFailed({ reason: `${what}: an installation without its id` });
      }
      const row = rows.find((r) => J.u64(J.at(r, "id")) === id);
      if (row !== undefined) {
        const access = accessOf(row, id);
        if (access === undefined) {
          return yield* new GitHubFailed({
            reason: `${what}: not an installation as GitHub sends one`,
          });
        }
        return { _tag: "Found", access } as const;
      }
      seen += rows.length;
      if (seen >= total) return partial ? { _tag: "SsoPartial" } : { _tag: "NotListed" };
      // Short of the count GitHub gave, and no more on this page: a list cut short.
      if (rows.length < PER_PAGE || page >= MAX_INSTALLATION_PAGES) {
        return yield* new GitHubFailed({
          reason: `GET /user/installations: ${seen} of the ${total} GitHub counted`,
        });
      }
    }
  });

/** The answer's body as JSON, or failing: `null` for none GitHub sends. */
const json = (what: string, sent: Sent<string>): Effect.Effect<J.Json, GitHubFailed> =>
  Effect.try({
    try: () => J.parseJson(sent.body),
    catch: () => new GitHubFailed({ reason: `${what}: ${sent.status}, not JSON` }),
  });

/**
 * The installation as the App reads it now, with `jwt` its JWT: the owner rule's other source of
 * approval (`Approval` in `@mergeloop/handlers`' `owners.ts`). Anything unreadable fails.
 */
export const installationAccess = (
  client: HttpClient.HttpClient,
  jwt: Effect.Effect<Redacted.Redacted<string>>,
  id: number,
): Effect.Effect<InstallationAccess, GitHubError> =>
  Effect.gen(function* () {
    const path = `/app/installations/${id}`;
    const what = `GET ${path}`;
    const sent = yield* ask(client, jwt, path);
    if (!isSuccess(sent.status)) {
      return yield* new GitHubFailed({ reason: `${what}: ${sent.status}` });
    }
    const access = accessOf(yield* json(what, sent), id);
    if (access === undefined) {
      return yield* new GitHubFailed({
        reason: `${what}: not an installation as GitHub sends one`,
      });
    }
    return access;
  });

/** A user call's refusal: 401 the token gone; 403 `GitHubForbidden`; anything else failing. */
const refusal = (what: string, sent: Sent<string>): UserError =>
  sent.status === 401
    ? new GitHubRevoked()
    : sent.status === 403
      ? new GitHubForbidden({ status: 403, body: sent.body })
      : new GitHubFailed({ reason: `${what}: ${sent.status}` });

/** The id of the token's user, as `/user` says it now. */
export const userId = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
): Effect.Effect<number, UserError> =>
  Effect.gen(function* () {
    const what = "GET /user";
    const sent = yield* ask(client, Effect.succeed(token), "/user");
    if (!isSuccess(sent.status)) return yield* refusal(what, sent);
    const id = J.u64(J.at(yield* json(what, sent), "id"));
    if (id === undefined || id === 0) {
      return yield* new GitHubFailed({ reason: `${what}: no id` });
    }
    return id;
  });

/** The roles GitHub gives an organization membership: any other answer does not read. */
const ROLES = ["admin", "member", "billing_manager"] as const;
const isRole = (r: unknown): r is (typeof ROLES)[number] => ROLES.some((x) => x === r);

/** What GitHub says of the token's user's membership of an organization. */
export type MembershipAnswer =
  /** A membership, as GitHub states it: `admin` is an owner. */
  | {
      readonly _tag: "Member";
      readonly state: "active" | "pending";
      readonly role: (typeof ROLES)[number];
    }
  /** None (404): not affiliated, as GitHub says it to them. */
  | { readonly _tag: "None" }
  /**
   * The organization enforces SAML single sign-on and the token is not authorized for it: a 403
   * with `X-GitHub-SSO`. Whether they are an owner GitHub will not say until they authorize it.
   */
  | { readonly _tag: "SsoRequired" };

/**
 * The token's user's membership of organization `org`: asked at its login, a login GitHub gave,
 * as one path segment; read only where the answer's `organization.id` is `org.id`. A 403 that is
 * no rate limit (the transport fails those) and no SAML refusal fails `GitHubForbidden`.
 */
export const orgMembership = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  org: { readonly login: string; readonly id: number },
): Effect.Effect<MembershipAnswer, UserError> =>
  Effect.gen(function* () {
    const name = segment(org.login);
    if (name === undefined) {
      return yield* new GitHubFailed({ reason: "an organization no path can name" });
    }
    const path = `/user/memberships/orgs/${name}`;
    const what = `GET ${path}`;
    const sent = yield* ask(client, Effect.succeed(token), path);
    if (sent.status === 404) return { _tag: "None" } as const;
    const sso = (sent.headers["x-github-sso"] ?? "").trim().toLowerCase();
    if (sent.status === 403 && sso.startsWith("required")) {
      return { _tag: "SsoRequired" } as const;
    }
    if (!isSuccess(sent.status)) return yield* refusal(what, sent);
    const body = yield* json(what, sent);
    const state = J.str(J.at(body, "state"));
    const role = J.str(J.at(body, "role"));
    const orgId = J.u64(J.at(body, "organization", "id"));
    if ((state !== "active" && state !== "pending") || !isRole(role)) {
      return yield* new GitHubFailed({ reason: `${what}: no membership as GitHub sends one` });
    }
    // The login now another organization's, or no organization named: not this one's membership.
    if (orgId !== org.id) {
      return yield* new GitHubFailed({
        reason: `${what}: the membership of organization ${orgId ?? "none"}, not ${org.id}`,
      });
    }
    return { _tag: "Member", state, role } as const;
  });
