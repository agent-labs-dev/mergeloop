// A session: finding it, checking it with GitHub each hour, and making one. `current_session`,
// `session_of`, `check_due`, `still_valid`, `recheck`, `create_session` and `save_workspaces` of
// `crates/web/src/auth.rs`. Times are unix ms; a user token's expiry is unix seconds, as the Rust
// seals it.
import { User } from "@mergeloop/github";
import type { Session, SessionKind } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import {
  CHECK_HOLD,
  MAX_STALE,
  PREP_BOUND,
  RECHECK,
  SAVE_BOUND,
  USER_SESSION,
} from "./constants.ts";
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
  /** Their GitHub user id, from sign-in; none for a session made before sessions kept it. */
  readonly userId: number | undefined;
  readonly installations: ReadonlyArray<number>;
  readonly tokenHash: string;
  readonly github: Option.Option<{ readonly nonce: Uint8Array; readonly ciphertext: Uint8Array }>;
}

/** The user a session is for. `None` for a setup session. */
export const signedInOf = (session: Session, tokenHash: string): Option.Option<SignedInSession> =>
  session.kind._tag === "User"
    ? Option.some({
        login: session.kind.login,
        userId: session.kind.userId,
        installations: session.kind.installations,
        tokenHash,
        github: session.github,
      })
    : Option.none();

/** A check's step that ran past its bound. */
const late = () => new AuthInternal({ reason: "a step of the check ran past its bound" });

/**
 * A bound on elapsed time, `ms` from now: each step run `within` it must begin before it runs
 * out, and is cut where it does. Measured on the monotonic clock, never the wall clock: a
 * request reads its wall clock once and holds it (the Worker's `oneClock`), and a bound on that
 * would hand every step its whole time again. The instant a request is at is for what is
 * stored and compared; how long it has taken is the monotonic clock's.
 */
export interface Deadline {
  readonly within: <A, E, R>(
    self: Effect.Effect<A, E | AuthInternal, R>,
  ) => Effect.Effect<A, E | AuthInternal, R>;
}

const elapsedMs = (since: bigint) =>
  Effect.map(Clock.monotonicTimeNanos, (n) => Number(n - since) / 1_000_000);

export const deadline = (ms: number): Effect.Effect<Deadline> =>
  Effect.map(Clock.monotonicTimeNanos, (start) => ({
    within: (self) =>
      Effect.flatMap(elapsedMs(start), (elapsed) =>
        elapsed >= ms
          ? Effect.fail(late())
          : Effect.timeoutOrElse(self, {
              duration: ms - elapsed,
              orElse: () => Effect.fail(late()),
            }),
      ),
  }));

/** `self`, ended `ms` after it begins: a write's own bound. */
const bounded =
  (ms: number) =>
  <A, E, R>(self: Effect.Effect<A, E | AuthInternal, R>): Effect.Effect<A, E | AuthInternal, R> =>
    Effect.timeoutOrElse(self, { duration: ms, orElse: () => Effect.fail(late()) });

/** Whether two sealed values are the same write: a seal draws a fresh nonce each time. */
const sameSeal = (a: Option.Option<Sealed>, b: Option.Option<Sealed>): boolean =>
  Option.isSome(a) && Option.isSome(b)
    ? bytesEqual(a.value.nonce, b.value.nonce) && bytesEqual(a.value.ciphertext, b.value.ciphertext)
    : Option.isNone(a) && Option.isNone(b);

const bytesEqual = (x: Uint8Array, y: Uint8Array): boolean =>
  x.length === y.length && x.every((v, i) => v === y[i]);

type Sealed = { readonly nonce: Uint8Array; readonly ciphertext: Uint8Array };

/** The token of the session as this check last knew it: what a refusal of it may delete. */
interface Progress {
  sealed: Option.Option<Sealed>;
}

/**
 * The session the token names, checked with GitHub when due.
 *
 * A check holds the session for `CHECK_HOLD` from its claim, for the single-use refresh token
 * alone: its steps before the refresh end within `PREP_BOUND` of the claim, the refresh within
 * the user-call timeout, `REFRESH_BOUND`, and its save, or the delete a refusal calls for,
 * within `SAVE_BOUND`. So by `CHECK_DEADLINE` after the claim, the token is spent and kept, or
 * neither. The reads of installations and the writes after them spend nothing: they keep each
 * call's own bound and may outlive the hold, and their failure is an outage, tolerated up to
 * `MAX_STALE`.
 */
export const sessionOf = (
  d: Deps,
  token: Redacted.Redacted<string>,
  now: number,
): Effect.Effect<Option.Option<Session>, AuthInternal | AuthLimited> =>
  Effect.gen(function* () {
    const tokenHash = yield* hash(Redacted.value(token));
    const read = d.sessions.session(tokenHash, now).pipe(Effect.mapError(internal));
    const found = yield* read;
    if (Option.isNone(found)) return Option.none();
    if (!checkDue(found.value, now)) return found;
    // The hold, and the bound of what comes before the refresh, count from this instant.
    const claimAt = yield* Clock.currentTimeMillis;
    const prepBound = yield* deadline(PREP_BOUND);
    const prep = prepBound.within;
    const claimed = yield* Effect.result(
      prep(
        d.sessions
          .claimCheck(tokenHash, claimAt, claimAt + CHECK_HOLD)
          .pipe(Effect.mapError(internal)),
      ),
    );
    // Another request is checking it, or the claim ran out of time: this one goes on with what
    // the session has.
    if (Result.isFailure(claimed) || !claimed.success) return stillValid(found.value, now);
    const progress: Progress = { sealed: found.value.github };
    const checked = yield* Effect.result(
      Effect.gen(function* () {
        // A check that finished since this request read the session spent its refresh token:
        // start from what that check saved.
        const again = yield* prep(read);
        if (Option.isNone(again)) return Option.none<Session>();
        if (!checkDue(again.value, claimAt)) return again;
        progress.sealed = again.value.github;
        return Option.some(yield* recheck(d, tokenHash, again.value, claimAt, prepBound, progress));
      }),
    );
    if (Result.isSuccess(checked)) return checked.success;
    if (checked.failure._tag === "GitHubRevoked") {
      // A session ends for a token GitHub refused only while it still holds that token: the
      // condition is the statement's, so a winner that wrote meanwhile keeps its session.
      const deleted = yield* Effect.result(
        bounded(SAVE_BOUND)(
          d.sessions.deleteIfSealed(tokenHash, progress.sealed).pipe(Effect.mapError(internal)),
        ),
      );
      if (Result.isSuccess(deleted) && deleted.success) {
        yield* Effect.logInfo("a session ended: GitHub no longer takes its token");
        return Option.none();
      }
      yield* Effect.logInfo(
        "GitHub refused a token the session no longer holds, or the delete stalled",
      );
    } else {
      // The hold runs out, and a later request tries again.
      yield* Effect.logWarning("could not check a session with GitHub").pipe(
        Effect.annotateLogs({ error: checked.failure._tag }),
      );
    }
    // The session as it now is: a refresh saved before a failure holds the only live token.
    const now_ = yield* read;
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
 * expire before the next check, and saves the session with them for another 30 days. Its steps
 * before the refresh run within `prepBound`, the claim's.
 * `GitHubRevoked` when GitHub no longer takes the token. `progress` is told of each token it
 * writes. See `sessionOf` for the bounds of its steps.
 */
export const recheck = (
  d: Deps,
  tokenHash: string,
  session: Session,
  claimAt: number,
  prepBound: Deadline,
  progress: Progress,
): Effect.Effect<Session, User.GitHubRevoked | AuthInternal | AuthLimited> =>
  Effect.gen(function* () {
    const prep = prepBound.within;
    const kind = session.kind;
    if (kind._tag !== "User" || Option.isNone(session.github)) {
      return yield* new AuthInternal({
        reason: "only a user session with a GitHub token is checked",
      });
    }
    const nowSecs = Math.floor(claimAt / 1000);
    // A key rotation that dropped the key it was sealed with ends the session.
    const opened = yield* Effect.result(prep(openUserToken(d, tokenHash, session.github.value)));
    if (Result.isFailure(opened)) {
      if (opened.failure === "unopenable") return yield* new User.GitHubRevoked();
      return yield* opened.failure;
    }
    let token = opened.success;
    const save = (next: Session) =>
      bounded(SAVE_BOUND)(d.sessions.update(tokenHash, next).pipe(Effect.mapError(internal))).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            progress.sealed = next.github;
          }),
        ),
      );
    // Ahead of the next check, so the token works for requests until then.
    if (User.expired(token, nowSecs + RECHECK / 1000)) {
      if (Option.isNone(token.refreshToken)) return yield* new User.GitHubRevoked();
      const creds = yield* prep(appCredentials(d));
      if (Option.isNone(creds)) return yield* new AuthInternal({ reason: "no GitHub App yet" });
      // GitHub spends the old refresh token once it answers. The call ends within its own
      // timeout, `REFRESH_BOUND`; the save of the new token within `SAVE_BOUND` after.
      token = yield* User.refreshUserToken(
        d.http,
        creds.value,
        token.refreshToken.value,
        nowSecs,
      ).pipe(
        Effect.catchTags({
          GitHubRateLimited: (e) => Effect.fail(internal(e)),
          GitHubFailed: (e) => Effect.fail(internal(e)),
          GitHubNotFound: (e) => Effect.fail(internal(e)),
        }),
      );
      yield* save({ ...session, github: Option.some(yield* sealToken(d, tokenHash, token)) });
    }
    // From here the refresh token is kept: nothing more is spent, and the hold may end.
    const installations = yield* User.installations(d.http, token.accessToken).pipe(
      Effect.catchTags({
        TooManyInstallations: () =>
          Effect.fail(new AuthInternal({ reason: "more installations than MergeLoop reads" })),
        GitHubRateLimited: (e) => Effect.fail(internal(e)),
        GitHubFailed: (e) => Effect.fail(internal(e)),
        GitHubNotFound: (e) => Effect.fail(internal(e)),
        GitHubForbidden: (e) => Effect.fail(internal(e)),
      }),
    );
    yield* bounded(SAVE_BOUND)(saveWorkspaces(d, installations, claimAt));
    // A session made before sessions kept the user's id gains it here, from GitHub, once: from
    // then on the limiter knows it as the one person its other sessions are.
    const userId =
      kind.userId ??
      (yield* User.user(d.http, token.accessToken).pipe(
        Effect.map((u) => (u.id === undefined || u.id === 0 ? undefined : u.id)),
        Effect.catchTags({
          GitHubRateLimited: (e) => Effect.fail(internal(e)),
          GitHubFailed: (e) => Effect.fail(internal(e)),
          GitHubNotFound: (e) => Effect.fail(internal(e)),
          GitHubForbidden: (e) => Effect.fail(internal(e)),
        }),
      ));
    const checked: Session = {
      kind: {
        _tag: "User",
        login: kind.login,
        avatarUrl: kind.avatarUrl,
        installations: installations.map((i) => i.id),
        ...(userId === undefined ? {} : { userId }),
      },
      checkedAt: claimAt,
      expiresAt: claimAt + USER_SESSION,
      // Sealed again each time, so a key rotation reaches every session in use.
      github: Option.some(yield* sealToken(d, tokenHash, token)),
    };
    // Past the hold, another check may have refreshed meanwhile: its token, not this one's,
    // is the session's now.
    const stored = yield* bounded(SAVE_BOUND)(
      d.sessions.session(tokenHash, claimAt).pipe(Effect.mapError(internal)),
    );
    if (Option.isSome(stored) && !sameSeal(stored.value.github, progress.sealed)) {
      return stored.value;
    }
    yield* save(checked);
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
