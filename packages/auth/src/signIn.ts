// Signing in with GitHub, for the browser or for an MCP client: `login`, `start_login`,
// `mcp_login`, `login_callback`, `install_destination` and `logout` of `crates/web/src/auth.rs`.
import { User } from "@mergeloop/github";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { addressKey, spend } from "./appBudget.ts";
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
import { type AuthError, describe, internal, shown, utcOf } from "./errors.ts";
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

/**
 * What a user is told whom GitHub lists more of the App's installations to than MergeLoop reads
 * (`MAX_INSTALLATION_PAGES` pages): at sign-in, and at a write the owner rule decides.
 */
export const TOO_MANY_INSTALLATIONS = `GitHub lists more than ${User.MAX_INSTALLATION_PAGES * 100} installations of MergeLoop's GitHub App to you, more than MergeLoop reads: ask an owner of one of your organizations to remove the App where it is not used.`;

/** Where GitHub sends the user back. */
export const callbackUrl = (d: Deps): string => `${d.config.publicUrl}/auth/callback`;

/** What one network address is told past its minute's sign-ins. */
export const SIGN_INS_LIMITED =
  "Too many sign-ins from your network this minute: try again in a minute.";

/** The label of a sign-in state's keyed digest. */
const STATE_LABEL = "sign-in-state-v1";

/**
 * A sign-in's state, as this server starts one: when it expires, a random part, and a digest of
 * both and the deployment's public URL that only this deployment can make, so another sharing its
 * key cannot take it. `~` parts it: base64url never holds one.
 */
const signedState = (d: Deps, now: number): Effect.Effect<string, AuthError> =>
  Effect.gen(function* () {
    const body = `${now + LOGIN_FLOW}~${randomToken(24)}`;
    const mac = yield* d.vault
      .keyedDigest(STATE_LABEL, `${d.config.publicUrl}|${body}`)
      .pipe(Effect.mapError(internal));
    return `${body}~${mac}`;
  });

/** When `state` expires, if this server started it and it has not: else `undefined`. */
const liveState = (d: Deps, state: string, now: number): Effect.Effect<number | undefined> =>
  Effect.gen(function* () {
    const parts = state.split("~");
    if (parts.length !== 3) return undefined;
    const [expires, nonce, mac] = parts as [string, string, string];
    const at = /^[0-9]{1,15}$/.test(expires) ? Number(expires) : undefined;
    if (at === undefined || at <= now) return undefined;
    const ours = yield* Effect.result(
      d.vault.keyedDigest(STATE_LABEL, `${d.config.publicUrl}|${expires}~${nonce}`),
    );
    if (Result.isFailure(ours)) return undefined;
    return (yield* secretsEqual(ours.success, mac)) ? at : undefined;
  });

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
    const signed = yield* Effect.result(signedState(d, now));
    if (Result.isFailure(signed)) return yield* failed(signed.failure, now);
    const state = signed.success;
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
 * has it, at its settings. The cookie's hint grants no access. Unlike the Rust, on purpose: the
 * Rust sent it to `/{account}/repos`, a page the dashboard only redirects to its settings.
 */
export const installDestination = (
  headers: Headers,
  installations: ReadonlyArray<User.UserInstallation>,
): string => {
  const id = Option.flatMap(readCookie(headers, INSTALL_COOKIE), (v) =>
    Option.fromNullishOr(parseU64(v)),
  );
  const found = installations.find((i) => Option.isSome(id) && i.id === id.value);
  // An account GitHub names empty would make `//settings`, a URL of another site.
  return found === undefined || found.account === ""
    ? "/"
    : `/${percentEncode(found.account)}/settings`;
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
    // An empty state is no sign-in's: `mp_oauth=.v` and `state=` never match. The two sides may
    // differ in length: compared as digests.
    return state !== undefined &&
      state !== "" &&
      dot > 0 &&
      (yield* secretsEqual(started.value.slice(0, dot), state))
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
  // Anyone who can plant a cookie can plant this one: its code still waits on the consent page,
  // which names the site it would go to.
  const mcp = Option.flatMap(readCookie(headers, MCP_COOKIE), clientOfCookie);
  // The session this sign-in made, if it got that far: a failure after ends it.
  const made: { token: Option.Option<Redacted.Redacted<string>> } = { token: Option.none() };
  const signIn = Effect.gen(function* () {
    if (q.error !== undefined) {
      return yield* bounce(`GitHub sign-in failed: ${oauthErrorCode(q.error)}`);
    }
    const code = q.code;
    if (code === undefined) return yield* bounce("GitHub sign-in failed");
    // A state this server started, and live: else no trade.
    const state = q.state ?? "";
    const expires = yield* liveState(d, state, now);
    if (expires === undefined) return yield* bounce("this sign-in link expired: try again");
    // A trade spends the App's OAuth allowance every sign-in and refresh shares: one network
    // address's sign-ins a minute are counted, as Cloudflare saw the request come.
    yield* spend(
      d.budget,
      addressKey(d.budget, headers["cf-connecting-ip"]),
      "signIns",
      SIGN_INS_LIMITED,
    );
    // Once a sign-in: its callback sent again trades nothing.
    const first = yield* Effect.flatMap(hash(state), (h) =>
      d.sessions.useSignIn(h, expires, now).pipe(Effect.mapError(internal)),
    );
    if (!first) return yield* bounce("this sign-in was finished already: try again");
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
      Effect.catchTag("TooManyInstallations", () => bounce(TOO_MANY_INSTALLATIONS)),
      Effect.mapError((e) => (e._tag === "AuthRefused" ? e : internal(e))),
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
        ...(user.id === undefined ? {} : { userId: user.id }),
      },
      Option.some(userToken),
      USER_SESSION,
      now,
    );
    made.token = Option.some(token);
    const destination = installDestination(headers, installations);
    // The client gets nothing until the user says yes on the consent page.
    return yield* Option.match(mcp, {
      onNone: () => Effect.succeed({ to: destination, set: [sessionCookie(d, token)] }),
      onSome: (client) =>
        Effect.map(ask(d, headers, client, token, user.login, now), (asked) => ({
          to: asked.page,
          set: [asked.cookie],
        })),
    });
  });
  return Effect.flatMap(Effect.result(signIn), (outcome) =>
    finishSignIn(d, mcp, made.token, outcome, now),
  );
};

const sessionCookie = (d: Deps, token: Redacted.Redacted<string>): string =>
  cookie(
    SESSION_COOKIE,
    Redacted.value(token),
    SESSION_COOKIE_AGE,
    secureCookies(d.config.publicUrl),
  );

/**
 * The one way out of a verified sign-in callback: the flow's cookies clear, whatever the
 * outcome, and a session it made ends if it failed after. A browser's failure goes back to the
 * dashboard; an MCP client's, to the client, as OAuth's `access_denied`.
 */
const finishSignIn = (
  d: Deps,
  mcp: Option.Option<McpClient>,
  made: Option.Option<Redacted.Redacted<string>>,
  outcome: Result.Result<{ readonly to: string; readonly set: ReadonlyArray<string> }, AuthError>,
  now: number,
): Effect.Effect<Reply> =>
  Effect.gen(function* () {
    const secure = secureCookies(d.config.publicUrl);
    const clear = [OAUTH_COOKIE, INSTALL_COOKIE, MCP_COOKIE].map((n) => clearCookie(n, secure));
    if (Result.isSuccess(outcome)) {
      return redirect(outcome.success.to, [...outcome.success.set, ...clear]);
    }
    // Past the network's minute (429), or the limiter down (503): said with when to come back.
    // Nothing was traded, so the sign-in may finish then, and its cookies stay.
    if (outcome.failure._tag === "AuthRefused" && outcome.failure.retryAfterSecs !== undefined) {
      return yield* refusalReply(outcome.failure, now);
    }
    if (Option.isSome(made)) {
      const ended = yield* Effect.result(
        Effect.flatMap(hash(Redacted.value(made.value)), (h) =>
          d.sessions.delete(h).pipe(Effect.mapError(internal)),
        ),
      );
      if (Result.isFailure(ended)) {
        yield* Effect.logError("could not end the session of a failed sign-in").pipe(
          Effect.annotateLogs({ error: describe(ended.failure, utcOf(now)) }),
        );
      }
    }
    if (Option.isSome(mcp)) {
      yield* Effect.logWarning("MCP sign-in failed").pipe(
        Effect.annotateLogs({ error: describe(outcome.failure, utcOf(now)) }),
      );
      return redirect(mcpRedirect(mcp.value, { error: shown(outcome.failure, utcOf(now)) }), clear);
    }
    const reply = yield* failed(outcome.failure, now);
    return reply._tag === "Redirect" ? { ...reply, cookies: [...reply.cookies, ...clear] } : reply;
  });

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
