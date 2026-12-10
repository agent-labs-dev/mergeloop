// Signing in with GitHub, for the browser or for an MCP client: `login`, `start_login`,
// `mcp_login`, `login_callback`, `install_destination` and `logout` of `crates/web/src/auth.rs`.
import { User } from "@mergeloop/github";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { secureCookies } from "./config.ts";
import { ask } from "./consent.ts";
import {
  INSTALL_COOKIE,
  LOGIN_FLOW,
  MCP_COOKIE,
  OAUTH_COOKIE,
  SESSION_COOKIE,
  SESSION_COOKIE_AGE,
  USER_SESSION,
} from "./constants.ts";
import { hash, pkce, randomToken, secretsEqual } from "./crypto.ts";
import { appCredentials, type Deps } from "./deps.ts";
import { type AuthError, describe, internal, utcOf } from "./errors.ts";
import {
  badQuery,
  clearCookie,
  cookie,
  fields,
  type Headers,
  parseU64,
  percentEncode,
  type Reply,
  readCookie,
  redirect,
  refusalReply,
  sessionToken,
} from "./http.ts";
import { clientCookie, clientOfCookie, type McpClient, mcpRedirect } from "./mcpClient.ts";
import { createSession, saveWorkspaces } from "./sessions.ts";
import { bounce, failed } from "./setup.ts";

/** Where GitHub sends the user back. */
export const callbackUrl = (d: Deps): string => `${d.config.publicUrl}/auth/callback`;

/**
 * To GitHub. The cookies say where the sign-in goes back to: the browser, or an MCP client. A
 * sign-in for one clears another's left over from before.
 */
export const startLogin = (
  d: Deps,
  mcp: Option.Option<string>,
  installationId: Option.Option<number>,
  now: number,
): Effect.Effect<Reply> =>
  Effect.gen(function* () {
    const creds = yield* Effect.result(appCredentials(d));
    if (Result.isFailure(creds)) return yield* failed(creds.failure, now);
    if (Option.isNone(creds.success)) return redirect("/");
    const state = randomToken(24);
    const { verifier, challenge } = yield* pkce;
    const url = User.authorizeUrl(creds.success.value, callbackUrl(d), state, challenge);
    const secure = secureCookies(d.config.publicUrl);
    // The cookie ties the callback to this browser, so nobody can sign you in as them. It holds
    // the verifier too, so the sign-in does not depend on this isolate.
    const client = (name: string, value: Option.Option<string>) =>
      Option.match(value, {
        onNone: () => clearCookie(name, secure),
        onSome: (v) => cookie(name, v, LOGIN_FLOW, secure),
      });
    return redirect(url, [
      cookie(OAUTH_COOKIE, `${state}.${verifier}`, LOGIN_FLOW, secure),
      client(MCP_COOKIE, mcp),
      client(
        INSTALL_COOKIE,
        Option.map(installationId, (id) => String(id)),
      ),
    ]);
  });

/** `GET /auth/login`: signs the browser in, to open workspace `installation_id` after. */
export const login = (d: Deps, query: URLSearchParams, now: number): Effect.Effect<Reply> => {
  const q = fields(query, ["installation_id"]);
  if ("duplicate" in q) {
    return refusalReply(badQuery(`duplicate field \`${q.duplicate}\``), now);
  }
  if (q.installation_id === undefined) return startLogin(d, Option.none(), Option.none(), now);
  const id = parseU64(q.installation_id);
  if (id === undefined) {
    return refusalReply(badQuery("installation_id: invalid digit found in string"), now);
  }
  return startLogin(d, Option.none(), Option.some(id), now);
};

/** Signs in with GitHub for the MCP client, which gets a one-time code for the session. */
export const mcpLogin = (d: Deps, client: McpClient, now: number): Effect.Effect<Reply> =>
  startLogin(d, Option.some(clientCookie(client)), Option.none(), now);

/**
 * Where the browser goes after a sign-in: the workspace just installed, if GitHub's fresh list
 * has it. The cookie's hint grants no access.
 */
export const installDestination = (
  headers: Headers,
  installations: ReadonlyArray<User.UserInstallation>,
): string => {
  const id = Option.flatMap(readCookie(headers, INSTALL_COOKIE), (v) =>
    Option.fromNullishOr(parseU64(v)),
  );
  const found = installations.find((i) => Option.isSome(id) && i.id === id.value);
  // An account GitHub names empty would make `//repos`, a URL of another site.
  return found === undefined || found.account === ""
    ? "/"
    : `/${percentEncode(found.account)}/repos`;
};

/**
 * What of GitHub's `error` the callback passes on: an OAuth error code (RFC 6749 4.1.2.1 names
 * them, as `access_denied`), 1 to 64 lowercase letters and underscores. Anything else is said to
 * be an error GitHub did not name: the query is not ours to repeat.
 */
export const oauthErrorCode = (error: string): string =>
  /^[a-z_]{1,64}$/.test(error) ? error : "an error GitHub did not name";

/**
 * The PKCE verifier of the browser's own sign-in, if the callback's `state` is that sign-in's:
 * `undefined` otherwise. GitHub sends the state back on an error too.
 */
const ownSignIn = (
  headers: Headers,
  state: string | undefined,
): Effect.Effect<{ readonly verifier: string } | { readonly refused: string }> =>
  Effect.gen(function* () {
    const started = readCookie(headers, OAUTH_COOKIE);
    const dot = Option.isSome(started) ? started.value.indexOf(".") : -1;
    if (Option.isNone(started) || dot < 0) {
      return { refused: "this sign-in link expired, or started in another browser: try again" };
    }
    // The two sides may differ in length: compared as digests.
    return state !== undefined && (yield* secretsEqual(started.value.slice(0, dot), state))
      ? { verifier: started.value.slice(dot + 1) }
      : { refused: "this sign-in started in another browser: try again" };
  });

/**
 * `GET /auth/callback`: GitHub signed the user in. A browser's sign-in gets its session cookie;
 * an MCP client's goes to the consent page first, and the client gets nothing until the user
 * says yes there.
 */
export const loginCallback = (
  d: Deps,
  headers: Headers,
  query: URLSearchParams,
  now: number,
): Effect.Effect<Reply> => {
  const q = fields(query, ["code", "state", "error"]);
  if ("duplicate" in q) {
    return refusalReply(badQuery(`duplicate field \`${q.duplicate}\``), now);
  }
  // Differs on purpose: the state is checked first, always. Any page can send a signed-in
  // visitor here; until the state is their own sign-in's, nothing of the query is acted on,
  // shown or sent on, and no cookie is touched. The Rust acted on `error` before the state.
  return Effect.flatMap(ownSignIn(headers, q.state), (own) =>
    "refused" in own
      ? failed(bounce(own.refused), now)
      : verified(d, headers, q, own.verifier, now),
  );
};

/** The rest of a callback whose state is the browser's own sign-in's. */
const verified = (
  d: Deps,
  headers: Headers,
  q: { readonly [name: string]: string | undefined },
  verifier: string,
  now: number,
): Effect.Effect<Reply> => {
  const secure = secureCookies(d.config.publicUrl);
  // Anyone who can plant a cookie can plant this one: its code still waits on the consent page,
  // which names the site it would go to.
  const mcp = Option.flatMap(readCookie(headers, MCP_COOKIE), clientOfCookie);
  const result = Effect.gen(function* () {
    if (q.error !== undefined) {
      return yield* bounce(`GitHub sign-in failed: ${oauthErrorCode(q.error)}`);
    }
    const code = q.code;
    if (code === undefined) return yield* bounce("GitHub sign-in failed");
    const creds = yield* appCredentials(d);
    if (Option.isNone(creds)) return yield* bounce("no GitHub App yet");
    const nowSecs = Math.floor(now / 1000);
    const userToken = yield* User.exchangeCode(
      d.http,
      creds.value,
      code,
      callbackUrl(d),
      verifier,
      nowSecs,
    ).pipe(Effect.mapError(internal));
    const user = yield* User.user(d.http, userToken.accessToken).pipe(Effect.mapError(internal));
    const installations = yield* User.installations(d.http, userToken.accessToken).pipe(
      Effect.mapError(internal),
    );
    yield* saveWorkspaces(d, installations, now);
    yield* Effect.logInfo("signed in").pipe(
      Effect.annotateLogs({ login: user.login, workspaces: installations.length }),
    );
    yield* d.config.signedIn({ login: user.login, avatarUrl: user.avatarUrl, installations });
    const token = yield* createSession(
      d,
      {
        _tag: "User",
        login: user.login,
        avatarUrl: user.avatarUrl,
        installations: installations.map((i) => i.id),
      },
      Option.some(userToken),
      USER_SESSION,
      now,
    );
    return { token, login: user.login, destination: installDestination(headers, installations) };
  });
  const clearOauth = clearCookie(OAUTH_COOKIE, secure);
  if (Option.isSome(mcp)) {
    const client = mcp.value;
    const clearMcp = clearCookie(MCP_COOKIE, secure);
    // The client gets nothing until the user says yes on the consent page.
    return result.pipe(
      Effect.flatMap((r) => ask(d, headers, client, r.token, r.login, now)),
      Effect.map(({ cookie: consent, page }) => redirect(page, [clearOauth, clearMcp, consent])),
      Effect.catch((e: AuthError) => {
        const error = describe(e, utcOf(now));
        return Effect.as(
          Effect.logWarning("MCP sign-in failed").pipe(Effect.annotateLogs({ error })),
          redirect(mcpRedirect(client, { error }), [clearOauth, clearMcp]),
        );
      }),
    );
  }
  return result.pipe(
    Effect.map(({ token, destination }) =>
      redirect(destination, [
        cookie(SESSION_COOKIE, Redacted.value(token), SESSION_COOKIE_AGE, secure),
        clearOauth,
        clearCookie(INSTALL_COOKIE, secure),
      ]),
    ),
    Effect.catch((e: AuthError) => failed(e, now)),
  );
};

/** `POST /auth/logout`: ends the session and clears its cookie. */
export const logout = (d: Deps, headers: Headers): Effect.Effect<Reply, AuthError> =>
  Effect.gen(function* () {
    const token = sessionToken(headers);
    if (Option.isSome(token)) {
      yield* d.sessions
        .delete(yield* hash(Redacted.value(token.value)))
        .pipe(Effect.mapError(internal));
    }
    return {
      _tag: "NoContent",
      cookies: [clearCookie(SESSION_COOKIE, secureCookies(d.config.publicUrl))],
    } as const;
  });
