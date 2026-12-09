// A session: finding it, checking it with GitHub each hour, and making one. `current_session`,
// `session_of`, `check_due`, `still_valid`, `recheck`, `create_session` and `save_workspaces` of
// `crates/web/src/auth.rs`. Times are unix ms; a user token's expiry is unix seconds, as the Rust
// seals it.
import { User } from "@mergeloop/github";
import type { Session, SessionKind } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { CHECK_DEADLINE, CHECK_HOLD, MAX_STALE, RECHECK, USER_SESSION } from "./constants.ts";
import { hash, randomToken } from "./crypto.ts";
import { appCredentials, type Deps } from "./deps.ts";
import { AuthInternal, type AuthLimited, internal } from "./errors.ts";
import { type Headers, sessionToken } from "./http.ts";

/** Where a session's GitHub token is sealed: it opens for this session only. */
export const sessionSecret = (tokenHash: string): string => `session/${tokenHash}`;
/** Where a login code's session token is sealed. */
export const codeSecret = (codeHash: string): string => `login-code/${codeHash}`;
/** Where a consent request's session token is sealed. */
export const consentSecret = (requestHash: string): string => `consent/${requestHash}`;

const UserTokenJson = Schema.fromJsonString(User.UserToken);
const decodeToken = Schema.decodeUnknownEffect(UserTokenJson);

/** The sealed JSON of a user's token, opened. A failure says so without quoting it. */
export const openUserToken = (
  d: Deps,
  tokenHash: string,
  sealed: { readonly nonce: Uint8Array; readonly ciphertext: Uint8Array },
): Effect.Effect<User.UserToken, "unopenable" | AuthInternal> =>
  d.vault.open(sessionSecret(tokenHash), sealed).pipe(
    Effect.mapError(() => "unopenable" as const),
    Effect.flatMap((opened) =>
      decodeToken(Redacted.value(opened.value)).pipe(
        Effect.mapError(
          () => new AuthInternal({ reason: "a session's GitHub token does not parse" }),
        ),
      ),
    ),
  );

const sealToken = (d: Deps, tokenHash: string, token: User.UserToken) =>
  d.vault
    .seal(sessionSecret(tokenHash), Redacted.make(Schema.encodeSync(UserTokenJson)(token)))
    .pipe(Effect.mapError(internal));

/**
 * A user session that keeps its GitHub token, an hour after its last check. A session from
 * before sessions kept it lasts out its time as it is.
 */
export const checkDue = (session: Session, now: number): boolean =>
  session.kind._tag === "User" &&
  Option.isSome(session.github) &&
  now - session.checkedAt >= RECHECK;

/**
 * A session not checked lately still counts, unless its installations are too old to trust.
 *
 * Differs on purpose: the Rust fails the request (a 500) once a session went `MAX_STALE`
 * unchecked; here the session does not count, so the request is signed out (a 401) and the
 * dashboard asks for a sign-in. The session is kept: GitHub may answer again.
 */
export const stillValid = (session: Session, now: number): Option.Option<Session> =>
  now - session.checkedAt < MAX_STALE ? Option.some(session) : Option.none();

/** Its kind's user, its token's hash, and its sealed GitHub token: whom a session signs in. */
export interface SignedInSession {
  readonly login: string;
  readonly installations: ReadonlyArray<number>;
  readonly tokenHash: string;
  readonly github: Option.Option<{ readonly nonce: Uint8Array; readonly ciphertext: Uint8Array }>;
}

/** The user a session is for. `None` for a setup session. */
export const signedInOf = (session: Session, tokenHash: string): Option.Option<SignedInSession> =>
  session.kind._tag === "User"
    ? Option.some({
        login: session.kind.login,
        installations: session.kind.installations,
        tokenHash,
        github: session.github,
      })
    : Option.none();

/** The session the token names, checked with GitHub when due. */
export const sessionOf = (
  d: Deps,
  token: Redacted.Redacted<string>,
  now: number,
): Effect.Effect<Option.Option<Session>, AuthInternal | AuthLimited> =>
  Effect.gen(function* () {
    const tokenHash = yield* hash(Redacted.value(token));
    const found = yield* d.sessions.session(tokenHash, now).pipe(Effect.mapError(internal));
    if (Option.isNone(found)) return Option.none();
    if (!checkDue(found.value, now)) return found;
    // Another request is checking it: this one goes on with what the session has.
    const claimed = yield* d.sessions
      .claimCheck(tokenHash, now, now + CHECK_HOLD)
      .pipe(Effect.mapError(internal));
    if (!claimed) return stillValid(found.value, now);
    // A check that finished since this request read the session spent its refresh token: start
    // from what that check saved.
    const again = yield* d.sessions.session(tokenHash, now).pipe(Effect.mapError(internal));
    if (Option.isNone(again)) return Option.none();
    if (!checkDue(again.value, now)) return again;
    const checked = yield* Effect.result(
      recheck(d, tokenHash, again.value, now).pipe(
        Effect.timeoutOrElse({
          duration: CHECK_DEADLINE,
          orElse: () =>
            Effect.fail(new AuthInternal({ reason: "the check ran past its deadline" })),
        }),
      ),
    );
    if (Result.isSuccess(checked)) return Option.some(checked.success);
    if (checked.failure._tag === "GitHubRevoked") {
      yield* Effect.logInfo("a session ended: GitHub no longer takes its token");
      yield* d.sessions.delete(tokenHash).pipe(Effect.mapError(internal));
      return Option.none();
    }
    // The hold runs out, and a later request tries again. The session as it now is: a refresh
    // the check saved before it failed holds the only token GitHub still takes.
    yield* Effect.logWarning("could not check a session with GitHub").pipe(
      Effect.annotateLogs({ error: checked.failure._tag }),
    );
    const now_ = yield* d.sessions.session(tokenHash, now).pipe(Effect.mapError(internal));
    return Option.flatMap(now_, (s) => stillValid(s, now));
  });

/** The session of the request's cookie or bearer token. */
export const currentSession = (
  d: Deps,
  headers: Headers,
  now: number,
): Effect.Effect<Option.Option<Session>, AuthInternal | AuthLimited> =>
  Option.match(sessionToken(headers), {
    onNone: () => Effect.succeed(Option.none()),
    onSome: (token) => sessionOf(d, token, now),
  });

/**
 * Reads the user's installations from GitHub again, refreshing their token first if it would
 * expire before the next check, and saves the session with them for another 30 days.
 * `GitHubRevoked` when GitHub no longer takes the token.
 */
export const recheck = (
  d: Deps,
  tokenHash: string,
  session: Session,
  now: number,
): Effect.Effect<Session, User.GitHubRevoked | AuthInternal | AuthLimited> =>
  Effect.gen(function* () {
    const kind = session.kind;
    if (kind._tag !== "User" || Option.isNone(session.github)) {
      return yield* new AuthInternal({
        reason: "only a user session with a GitHub token is checked",
      });
    }
    const nowSecs = Math.floor(now / 1000);
    // A key rotation that dropped the key it was sealed with ends the session.
    const opened = yield* Effect.result(openUserToken(d, tokenHash, session.github.value));
    if (Result.isFailure(opened)) {
      if (opened.failure === "unopenable") return yield* new User.GitHubRevoked();
      return yield* opened.failure;
    }
    let token = opened.success;
    let checked: Session = session;
    // Ahead of the next check, so the token works for requests until then.
    if (User.expired(token, nowSecs + RECHECK / 1000)) {
      if (Option.isNone(token.refreshToken)) return yield* new User.GitHubRevoked();
      const creds = yield* appCredentials(d);
      if (Option.isNone(creds)) return yield* new AuthInternal({ reason: "no GitHub App yet" });
      const refresh = token.refreshToken.value;
      const base = checked;
      // GitHub spent the old refresh token once it answers: the new one is kept before anything
      // else can fail, and the deadline cannot cut in between.
      [token, checked] = yield* Effect.uninterruptibleMask((restore) =>
        restore(User.refreshUserToken(d.http, creds.value, refresh, nowSecs)).pipe(
          Effect.catchTags({
            GitHubRateLimited: (e) => Effect.fail(internal(e)),
            GitHubFailed: (e) => Effect.fail(internal(e)),
            GitHubNotFound: (e) => Effect.fail(internal(e)),
          }),
          Effect.flatMap((fresh) =>
            Effect.gen(function* () {
              const saved: Session = {
                ...base,
                github: Option.some(yield* sealToken(d, tokenHash, fresh)),
              };
              yield* d.sessions.update(tokenHash, saved).pipe(Effect.mapError(internal));
              return [fresh, saved] as const;
            }),
          ),
        ),
      );
    }
    const installations = yield* User.installations(d.http, token.accessToken).pipe(
      Effect.catchTags({
        GitHubRateLimited: (e) => Effect.fail(internal(e)),
        GitHubFailed: (e) => Effect.fail(internal(e)),
        GitHubNotFound: (e) => Effect.fail(internal(e)),
        GitHubForbidden: (e) => Effect.fail(internal(e)),
      }),
    );
    yield* saveWorkspaces(d, installations, now);
    checked = {
      kind: {
        _tag: "User",
        login: kind.login,
        avatarUrl: kind.avatarUrl,
        installations: installations.map((i) => i.id),
      },
      checkedAt: now,
      expiresAt: now + USER_SESSION,
      // Sealed again each time, so a key rotation reaches every session in use.
      github: Option.some(yield* sealToken(d, tokenHash, token)),
    };
    yield* d.sessions.update(tokenHash, checked).pipe(Effect.mapError(internal));
    return checked;
  });

/** Remembers the account of each installation, as GitHub showed it. */
export const saveWorkspaces = (
  d: Deps,
  installations: ReadonlyArray<User.UserInstallation>,
  now: number,
): Effect.Effect<void, AuthInternal | AuthLimited> =>
  d.workspaces
    .saveWorkspaces(
      installations.map((i) => ({
        installationId: i.id,
        account: i.account,
        accountType: i.accountType,
        avatarUrl: i.avatarUrl,
      })),
      now,
    )
    .pipe(Effect.mapError(internal));

/** Stores a new session and returns its token. A user session keeps their GitHub token. */
export const createSession = (
  d: Deps,
  kind: SessionKind,
  github: Option.Option<User.UserToken>,
  ttl: number,
  now: number,
): Effect.Effect<Redacted.Redacted<string>, AuthInternal | AuthLimited> =>
  Effect.gen(function* () {
    const token = randomToken(32);
    const tokenHash = yield* hash(token);
    const sealed = Option.isSome(github)
      ? Option.some(yield* sealToken(d, tokenHash, github.value))
      : Option.none();
    yield* d.sessions
      .create(tokenHash, { kind, expiresAt: now + ttl, checkedAt: now, github: sealed })
      .pipe(Effect.mapError(internal));
    return Redacted.make(token, { label: "session-token" });
  });
