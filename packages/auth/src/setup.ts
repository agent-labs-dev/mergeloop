// Self-hosted, before the GitHub App exists: the server's setup token unlocks a setup session,
// which creates the App through GitHub's manifest flow. `unlock`, `start_manifest`,
// `manifest_callback` and `installed` of `crates/web/src/auth.rs`.
import { Str } from "@mergeloop/core";
import { User } from "@mergeloop/github";
import { GITHUB_APP, Scope } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { secureCookies } from "./config.ts";
import { MANIFEST_COOKIE, MANIFEST_FLOW, SESSION_COOKIE, SETUP_SESSION } from "./constants.ts";
import { hash, randomToken, secretsEqual } from "./crypto.ts";
import { appCredentials, type Deps } from "./deps.ts";
import { type AuthError, AuthRefused, describe, internal, refused, utcOf } from "./errors.ts";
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
    if (owner === "" || !/^[A-Za-z0-9-]+$/.test(owner)) {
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
    if (code === undefined || state === undefined)
      return yield* bounce("GitHub did not create the App");
    // The cookie only ties the callback to the browser: whoever calls can set it. The setup
    // session, which the setup token unlocked, is what lets the App be created.
    if (!isSetup(yield* currentSession(d, headers, now))) {
      return yield* bounce("enter the setup token first");
    }
    const started = readCookie(headers, MANIFEST_COOKIE);
    if (!(Option.isSome(started) && (yield* secretsEqual(started.value, state)))) {
      return yield* bounce("this setup link expired, or started in another browser: start again");
    }
    if (Option.isSome(d.config.hostedApp)) {
      return yield* bounce("this MergeLoop uses the hosted GitHub App");
    }
    if (Option.isSome(yield* appCredentials(d)))
      return yield* bounce("the GitHub App already exists");
    const creds = yield* User.convertManifest(d.http, code).pipe(Effect.mapError(internal));
    const stored = Schema.encodeSync(Schema.fromJsonString(User.AppCredentials))(creds);
    // The check above and this write are not one step: of two callbacks at once, both may pass
    // it. The write is, and only the first stores its App.
    const first = yield* d.vault
      .setIfAbsent(Scope.instance, GITHUB_APP, Redacted.make(stored))
      .pipe(Effect.mapError(internal));
    // Setup is over either way: the session that unlocked it ends.
    yield* endSetupSession(d, headers);
    if (!first) {
      return yield* bounce(
        `the GitHub App already exists: the one GitHub just created, ${creds.slug}, is unused and can be deleted in its owner's GitHub settings (${creds.htmlUrl})`,
      );
    }
    yield* Effect.logInfo("GitHub App created").pipe(Effect.annotateLogs({ app: creds.slug }));
    const secure = secureCookies(d.config.publicUrl);
    return redirect(User.installUrl(creds), [
      clearCookie(MANIFEST_COOKIE, secure),
      clearCookie(SESSION_COOKIE, secure),
    ]);
  }).pipe(Effect.catch((e: AuthError) => failed(e, now)));
};

/** Deletes the request's setup session: setup is over. */
const endSetupSession = (d: Deps, headers: Headers): Effect.Effect<void, AuthError> =>
  Option.match(sessionToken(headers), {
    onNone: () => Effect.void,
    onSome: (t) =>
      Effect.flatMap(hash(Redacted.value(t)), (h) =>
        d.sessions.delete(h).pipe(Effect.mapError(internal)),
      ),
  });

/** Why a sign-in or the setup stopped, for the dashboard to show. */
export const bounce = (message: string): AuthRefused => new AuthRefused({ status: 400, message });

/** A failed sign-in or setup, back to the dashboard, which shows why. */
export const failed = (e: AuthError, now: number): Effect.Effect<Reply> => {
  const why = describe(e, utcOf(now));
  return Effect.as(
    Effect.logWarning("sign-in or setup failed").pipe(Effect.annotateLogs({ error: why })),
    errorRedirect(why),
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
