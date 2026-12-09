// Self-hosted, before the GitHub App exists: the server's setup token unlocks a setup session,
// which creates the App through GitHub's manifest flow. `unlock`, `start_manifest`,
// `manifest_callback` and `installed` of `crates/web/src/auth.rs`.
import { Str } from "@mergeloop/core";
import { User } from "@mergeloop/github";
import { GITHUB_APP, Scope } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { secureCookies } from "./config.ts";
import { MANIFEST_COOKIE, MANIFEST_FLOW, SESSION_COOKIE, SETUP_SESSION } from "./constants.ts";
import { hash, randomToken, secretsEqual } from "./crypto.ts";
import { appCredentials, type Deps } from "./deps.ts";
import {
  type AuthError,
  AuthRefused,
  describe,
  internal,
  refused,
  shown,
  utcOf,
} from "./errors.ts";
import {
  badJson,
  badQuery,
  clearCookie,
  cookie,
  errorRedirect,
  fields,
  type Headers,
  json,
  parseU64,
  type Reply,
  readCookie,
  redirect,
  refusalReply,
  sessionToken,
} from "./http.ts";
import { validOwner } from "./names.ts";
import { createSession, currentSession } from "./sessions.ts";

/** A JSON body's fields, as serde requires them: a missing or mistyped one is a 422. */
const decodeBody = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  body: unknown,
): Effect.Effect<S["Type"], AuthRefused> =>
  Schema.decodeUnknownEffect(schema)(body).pipe(
    Effect.mapError((e) => badJson(e.message.split("\n")[0] ?? "")),
  ) as Effect.Effect<S["Type"], AuthRefused>;

const UnlockBody = Schema.Struct({ token: Schema.String });
const ManifestBody = Schema.Struct({ owner: Schema.String, organization: Schema.Boolean });

const isSetup = (s: Option.Option<{ readonly kind: { readonly _tag: string } }>) =>
  Option.isSome(s) && s.value.kind._tag === "Setup";

/**
 * `POST /api/setup/unlock`: the setup token, for a setup session of an hour.
 *
 * Differs on purpose: the token is the deploy's `MERGELOOP_SETUP_TOKEN`, the same on every
 * isolate, and setup is done once the App exists in the vault, whatever the token. The Rust
 * generates a token per process and forgets it in the one that created the App.
 */
export const unlock = (d: Deps, body: unknown, now: number): Effect.Effect<Reply, AuthError> =>
  Effect.gen(function* () {
    const { token } = yield* decodeBody(UnlockBody, body);
    if (Option.isSome(yield* appCredentials(d))) {
      return yield* refused(409, "Setup is done. Sign in with GitHub.");
    }
    const expected = d.setupToken.expected;
    if (Option.isNone(expected)) {
      return yield* refused(
        409,
        "Setup is off: set MERGELOOP_SETUP_TOKEN to a token generated with `openssl rand -base64 32` (at least 32 characters of printable ASCII), deploy again, then enter it here.",
      );
    }
    if (!(yield* secretsEqual(Str.trim(token), Redacted.value(expected.value)))) {
      return yield* refused(403, "That is not the setup token.");
    }
    const session = yield* createSession(d, { _tag: "Setup" }, Option.none(), SETUP_SESSION, now);
    const set = cookie(
      SESSION_COOKIE,
      Redacted.value(session),
      SETUP_SESSION,
      secureCookies(d.config.publicUrl),
    );
    return { _tag: "NoContent", cookies: [set] } as const;
  });

/**
 * `POST /api/setup/manifest`: the form the browser posts to GitHub to create the App, and a
 * cookie with its `state`, for a setup session.
 */
export const startManifest = (
  d: Deps,
  headers: Headers,
  body: unknown,
  now: number,
): Effect.Effect<Reply, AuthError> =>
  Effect.gen(function* () {
    const request = yield* decodeBody(ManifestBody, body);
    if (!isSetup(yield* currentSession(d, headers, now))) {
      return yield* refused(401, "enter the setup token first");
    }
    if (Option.isSome(yield* appCredentials(d))) {
      return yield* refused(409, "The GitHub App already exists.");
    }
    const owner = Str.trim(request.owner);
    // An account's name, by the alphabet `names.ts` keeps for every name of GitHub's.
    if (!validOwner(owner)) {
      return yield* refused(400, "the owner must be a GitHub account name");
    }
    // In the browser's cookie, not in this process: a restart, or another isolate, takes the
    // callback too.
    const state = randomToken(24);
    const set = cookie(MANIFEST_COOKIE, state, MANIFEST_FLOW, secureCookies(d.config.publicUrl));
    const form = {
      action: User.manifestFormUrl(owner, request.organization, state),
      manifest: User.sortedJson(User.manifest(d.config.publicUrl, owner)),
    };
    return json(200, JSON.stringify(form), { cookies: [set] });
  });

/**
 * `GET /setup/callback`: GitHub created the App. Stores its credentials, then sends the user to
 * install it. Any failure goes back to the dashboard, which shows it.
 *
 * Until the state is verified, nothing is touched: the query may be anyone's. From then on,
 * every way out goes through `finishSetup`, which ends the setup session and clears the flow's
 * cookies.
 */
export const manifestCallback = (
  d: Deps,
  headers: Headers,
  query: URLSearchParams,
  now: number,
): Effect.Effect<Reply> => {
  const q = fields(query, ["code", "state"]);
  if ("duplicate" in q) {
    return refusalReply(badQuery(`duplicate field \`${q.duplicate}\``), now);
  }
  return Effect.gen(function* () {
    const code = q.code;
    const state = q.state;
    if (code === undefined || state === undefined || state === "") {
      return yield* failed(bounce("GitHub did not create the App"), now);
    }
    // The cookie only ties the callback to the browser: whoever calls can set it. The setup
    // session, which the setup token unlocked, is what lets the App be created.
    const session = yield* Effect.result(currentSession(d, headers, now));
    if (Result.isFailure(session)) return yield* failed(session.failure, now);
    if (!isSetup(session.success)) return yield* failed(bounce("enter the setup token first"), now);
    const started = readCookie(headers, MANIFEST_COOKIE);
    if (!(Option.isSome(started) && (yield* secretsEqual(started.value, state)))) {
      return yield* failed(
        bounce("this setup link expired, or started in another browser: start again"),
        now,
      );
    }
    const outcome = yield* Effect.result(createApp(d, code));
    return yield* finishSetup(d, headers, outcome, now);
  });
};

/**
 * What a verified callback makes of the code: the App, stored. A failure after GitHub made the
 * App, which is then not ours, names it, by slug and URL.
 */
const createApp = (d: Deps, code: string): Effect.Effect<User.AppCredentials, AuthError> =>
  Effect.gen(function* () {
    if (Option.isSome(d.config.hostedApp)) {
      return yield* bounce("this MergeLoop uses the hosted GitHub App");
    }
    // Before the code is traded: an App GitHub made for nothing is one to delete by hand.
    if (Option.isSome(yield* appCredentials(d))) {
      return yield* bounce("the GitHub App already exists");
    }
    const creds = yield* User.convertManifest(d.http, code).pipe(Effect.mapError(internal));
    const unused = (why: string) =>
      `${why}: the one GitHub just created, ${creds.slug}, is unused and can be deleted in its owner's GitHub settings (${creds.htmlUrl})`;
    const stored = Schema.encodeSync(Schema.fromJsonString(User.AppCredentials))(creds);
    // The check above and this write are not one step: of two callbacks at once, both may pass
    // it. The write is, and only the first stores its App.
    const first = yield* d.vault
      .setIfAbsent(Scope.instance, GITHUB_APP, Redacted.make(stored))
      .pipe(
        Effect.catch((e) =>
          Effect.andThen(
            Effect.logError("a GitHub App was created and could not be stored").pipe(
              Effect.annotateLogs({ app: creds.slug, url: creds.htmlUrl, error: e._tag }),
            ),
            Effect.fail(bounce(unused("the GitHub App could not be stored"))),
          ),
        ),
      );
    if (!first) {
      yield* Effect.logWarning("a GitHub App was created after another was stored").pipe(
        Effect.annotateLogs({ app: creds.slug, url: creds.htmlUrl }),
      );
      return yield* bounce(unused("the GitHub App already exists"));
    }
    yield* Effect.logInfo("GitHub App created").pipe(Effect.annotateLogs({ app: creds.slug }));
    return creds;
  });

/** Deletes the request's setup session: setup is over. */
const endSetupSession = (d: Deps, headers: Headers): Effect.Effect<void, AuthError> =>
  Option.match(sessionToken(headers), {
    onNone: () => Effect.void,
    onSome: (t) =>
      Effect.flatMap(hash(Redacted.value(t)), (h) =>
        d.sessions.delete(h).pipe(Effect.mapError(internal)),
      ),
  });

/**
 * The one way out of a verified setup callback: the setup session ends and the flow's cookies
 * clear, whatever the outcome. Ending the session failing after the App was stored is logged,
 * and is no error: setup succeeded.
 */
const finishSetup = (
  d: Deps,
  headers: Headers,
  outcome: Result.Result<User.AppCredentials, AuthError>,
  now: number,
): Effect.Effect<Reply> =>
  Effect.gen(function* () {
    const ended = yield* Effect.result(endSetupSession(d, headers));
    if (Result.isFailure(ended)) {
      yield* Effect.logError("could not end the setup session").pipe(
        Effect.annotateLogs({ error: describe(ended.failure, utcOf(now)) }),
      );
    }
    const secure = secureCookies(d.config.publicUrl);
    const clear = [clearCookie(MANIFEST_COOKIE, secure), clearCookie(SESSION_COOKIE, secure)];
    if (Result.isSuccess(outcome)) return redirect(User.installUrl(outcome.success), clear);
    const reply = yield* failed(outcome.failure, now);
    return reply._tag === "Redirect" ? { ...reply, cookies: [...reply.cookies, ...clear] } : reply;
  });

/** Why a sign-in or the setup stopped, for the dashboard to show. */
export const bounce = (message: string): AuthRefused => new AuthRefused({ status: 400, message });

/** A failed sign-in or setup, back to the dashboard, which shows why. */
export const failed = (e: AuthError, now: number): Effect.Effect<Reply> => {
  const why = describe(e, utcOf(now));
  return Effect.as(
    Effect.logWarning("sign-in or setup failed").pipe(Effect.annotateLogs({ error: why })),
    errorRedirect(shown(e, utcOf(now))),
  );
};

/**
 * `GET /setup/installed` and `/auth/installed`: GitHub sends the user here after they install the
 * App. Signing in again adds the new workspace to the session.
 */
export const installed = (query: URLSearchParams): Effect.Effect<Reply, AuthRefused> =>
  Effect.gen(function* () {
    const q = fields(query, ["installation_id"]);
    if ("duplicate" in q) return yield* badQuery(`duplicate field \`${q.duplicate}\``);
    if (q.installation_id === undefined) return redirect("/auth/login");
    const id = parseU64(q.installation_id);
    if (id === undefined) return yield* badQuery("installation_id: invalid digit found in string");
    return redirect(`/auth/login?installation_id=${id}`);
  });
