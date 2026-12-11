// Who owns an installation's account, as GitHub says it now: the reads the owner rule of a
// workspace-wide write makes. None is in the Rust, which lets any member write.
//
// - `installationAccess`, as the App: `GET /app/installations/{id}`. Its account (id, login,
//   type) and whether the installation has granted the App `members` (read or write), which only
//   an organization's owners can grant, and only the App's owner can take away.
// - `userId`, as the user: `GET /user`, the token's user's id.
// - `orgMembership`, as the user: `GET /user/memberships/orgs/{org}`, the user's own membership,
//   which a user token can read only where the installation granted `members`. 404 is none.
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
import { GitHubForbidden, GitHubRevoked, type UserError } from "./errors.ts";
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
): Effect.Effect<Sent<string>, GitHubError> => {
  const what = `GET ${path}`;
  return sendText(
    client,
    what,
    Effect.map(credential, (t) => githubRequest("GET", path, t)),
    { retries: false, redirects: false, maxBytes: OWNER_BYTES },
  ).pipe(withUserTimeout(what));
};

/** The answer's body as JSON, or failing: `null` for none GitHub sends. */
const json = (what: string, sent: Sent<string>): Effect.Effect<J.Json, GitHubFailed> =>
  Effect.try({
    try: () => J.parseJson(sent.body),
    catch: () => new GitHubFailed({ reason: `${what}: ${sent.status}, not JSON` }),
  });

/** The installation as the App reads it now, with `jwt` its JWT. Anything unreadable fails. */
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
    const body = yield* json(what, sent);
    const answered = J.u64(J.at(body, "id"));
    const accountId = J.u64(J.at(body, "account", "id"));
    const accountLogin = J.str(J.at(body, "account", "login"));
    const accountType = J.str(J.at(body, "account", "type"));
    const permissions = J.at(body, "permissions");
    const members = J.at(permissions, "members");
    if (
      answered !== id ||
      accountId === undefined ||
      accountId === 0 ||
      accountLogin === undefined ||
      segment(accountLogin) === undefined ||
      (accountType !== "Organization" && accountType !== "User") ||
      J.obj(permissions) === undefined ||
      (members !== null && members !== "read" && members !== "write")
    ) {
      return yield* new GitHubFailed({
        reason: `${what}: not an installation as GitHub sends one`,
      });
    }
    // A missing key reads as `null`: GitHub lists no `members`.
    return { id, accountId, accountLogin, accountType, members: members !== null };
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

/** What GitHub says of the token's user's membership of an organization. */
export type MembershipAnswer =
  /** A membership, as GitHub states it: `admin` is an owner. */
  | { readonly _tag: "Member"; readonly state: "active" | "pending"; readonly role: string }
  /** None (404): not affiliated, as GitHub says it to them. */
  | { readonly _tag: "None" }
  /**
   * The organization enforces SAML single sign-on and the token is not authorized for it: a 403
   * with `X-GitHub-SSO`. Whether they are an owner GitHub will not say until they authorize it.
   */
  | { readonly _tag: "SsoRequired" };

/**
 * The token's user's membership of `org`, a login GitHub gave, as one path segment. A 403 that is
 * no rate limit (the transport fails those) and no SAML refusal fails `GitHubForbidden`.
 */
export const orgMembership = (
  client: HttpClient.HttpClient,
  token: Redacted.Redacted<string>,
  org: string,
): Effect.Effect<MembershipAnswer, UserError> =>
  Effect.gen(function* () {
    const name = segment(org);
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
    if ((state !== "active" && state !== "pending") || role === undefined) {
      return yield* new GitHubFailed({ reason: `${what}: no membership as GitHub sends one` });
    }
    return { _tag: "Member", state, role } as const;
  });
