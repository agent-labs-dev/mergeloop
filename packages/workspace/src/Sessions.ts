// Dashboard and MCP sign-in: sessions, one-time login codes and consent requests. Ported from the
// session, login code and consent methods of `Store` in `crates/store/src/lib.rs`, as
// `crates/web/src/auth.rs` and `oauth.rs` use them. Times are unix milliseconds here, seconds in
// Postgres.

import { StoreError, wrap } from "@mergeloop/store/errors";
import { naturals } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "./Batch.ts";
import { bytesOf, recordFits } from "./internal.ts";

/** A value the vault encrypted. */
export interface Sealed {
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
}

export type SessionKind =
  /** Signed in with GitHub. `installations` are the ones the user could access then. */
  | {
      readonly _tag: "User";
      readonly login: string;
      readonly avatarUrl: string;
      readonly installations: ReadonlyArray<number>;
      /** Their GitHub user id, as GitHub gave it at sign-in; none for a session made before it. */
      readonly userId?: number | undefined;
    }
  /** Unlocked with the setup token, before the GitHub App exists. */
  | { readonly _tag: "Setup" };

export interface Session {
  readonly kind: SessionKind;
  readonly expiresAt: number;
  /** When the user's installations were last read from GitHub. */
  readonly checkedAt: number;
  /** The user's GitHub token, sealed. `None` for a setup session. */
  readonly github: Option.Option<Sealed>;
}

/** A one-time code that hands a session to an MCP client, in OAuth's code flow. */
export interface LoginCode {
  readonly tokenHash: string;
  /** The app's PKCE challenge: base64url SHA-256 of its verifier. */
  readonly challenge: string;
  readonly token: Sealed;
  readonly expiresAt: number;
}

/** A sign-in for an MCP client that waits for the user's answer on the consent page. */
export interface Consent {
  /** The SHA-256 of the secret in the cookie of the browser that signed in. */
  readonly browserHash: string;
  readonly tokenHash: string;
  readonly token: Sealed;
  /** Who asks, and where the answer goes, as the server wrote it. */
  readonly client: string;
  readonly login: string;
  readonly expiresAt: number;
}

/**
 * What a take of a code or a consent did. A take is final whatever it finds: `Expired` deleted
 * the code and its session too, so no other Worker, its clock a little behind, takes it later.
 */
export type Taken<A> =
  | { readonly _tag: "Taken"; readonly value: A }
  | { readonly _tag: "Expired" }
  | { readonly _tag: "Missing" };

/**
 * What a bounded sweep did: how many rows it deleted, and how many are still due, counted up to
 * `REMAINING_CAP` so the count stays as cheap as the sweep: call again while it is not 0.
 */
export interface Swept {
  readonly deleted: number;
  readonly remaining: number;
}

/** How many expired sign-ins one `useSignIn` deletes as it goes: more than it ever adds. */
export const SIGN_IN_SWEEP = 16;

/** How far a sweep counts what is still due. */
export const REMAINING_CAP = 10_000;

/**
 * Refuses a sweep's `limit` below 1: a sweep that may delete nothing never ends a caller's
 * `while (remaining > 0)`.
 */
export const sweepSize = (limit: number): Effect.Effect<void, StoreError> =>
  Effect.flatMap(naturals({ limit }), () =>
    limit < 1
      ? Effect.fail(new StoreError({ message: `a sweep of ${limit}: at least 1` }))
      : Effect.void,
  );

/** What `deleteExpired` deleted, of each kind. `deleted` is their sum. */
export interface SweptSessions extends Swept {
  readonly sessions: number;
  readonly codes: number;
  readonly consents: number;
}

type SessionRow = {
  kind: string;
  login: string | null;
  avatar_url: string | null;
  installations: string;
  user_id: number | null;
  expires_at: number;
  checked_at: number;
  github_nonce: unknown;
  github_ciphertext: unknown;
};

type CodeRow = {
  token_hash: string;
  challenge: string;
  token_nonce: unknown;
  token_ciphertext: unknown;
  expires_at: number;
};

type ConsentRow = {
  browser_hash: string;
  token_hash: string;
  token_nonce: unknown;
  token_ciphertext: unknown;
  client: string;
  login: string;
  expires_at: number;
};

const decodeInstallations = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.Number)),
);

const session = (row: SessionRow): Effect.Effect<Session, StoreError> =>
  Effect.gen(function* () {
    if (row.kind === "user" && (row.login === null || row.avatar_url === null)) {
      return yield* new StoreError({ message: "a user session without its login or avatar" });
    }
    const kind: SessionKind =
      row.kind === "user"
        ? {
            _tag: "User",
            login: row.login ?? "",
            avatarUrl: row.avatar_url ?? "",
            installations: yield* decodeInstallations(row.installations).pipe(
              Effect.mapError((cause) => new StoreError({ message: "bad installations", cause })),
            ),
            ...(row.user_id === null ? {} : { userId: row.user_id }),
          }
        : { _tag: "Setup" };
    const github =
      row.github_nonce !== null && row.github_ciphertext !== null
        ? Option.some({
            nonce: bytesOf(row.github_nonce),
            ciphertext: bytesOf(row.github_ciphertext),
          })
        : Option.none();
    return { kind, expiresAt: row.expires_at, checkedAt: row.checked_at, github };
  });

const loginCode = (row: CodeRow): LoginCode => ({
  tokenHash: row.token_hash,
  challenge: row.challenge,
  token: { nonce: bytesOf(row.token_nonce), ciphertext: bytesOf(row.token_ciphertext) },
  expiresAt: row.expires_at,
});

const consent = (row: ConsentRow): Consent => ({
  browserHash: row.browser_hash,
  tokenHash: row.token_hash,
  token: { nonce: bytesOf(row.token_nonce), ciphertext: bytesOf(row.token_ciphertext) },
  client: row.client,
  login: row.login,
  expiresAt: row.expires_at,
});

/** The kind's columns: `kind`, `login`, `avatar_url`, `installations`. */
const kindColumns = (kind: SessionKind) =>
  kind._tag === "User"
    ? (["user", kind.login, kind.avatarUrl, JSON.stringify(kind.installations)] as const)
    : (["setup", null, null, "[]"] as const);

/** A session's whole record, as `recordFits` counts it. */
const sessionRecord = (tokenHash: string, s: Session) => {
  const [kind, login, avatar, installations] = kindColumns(s.kind);
  return {
    token_hash: tokenHash,
    kind,
    login,
    avatar_url: avatar,
    installations,
    user_id: s.kind._tag === "User" ? (s.kind.userId ?? null) : null,
    github_nonce: Option.getOrNull(Option.map(s.github, (g) => g.nonce)),
    github_ciphertext: Option.getOrNull(Option.map(s.github, (g) => g.ciphertext)),
  };
};

export class Sessions extends Context.Service<
  Sessions,
  {
    /** `tokenHash` is the SHA-256 of the cookie value, so a leaked database holds no live session. */
    readonly create: (tokenHash: string, session: Session) => Effect.Effect<void, StoreError>;
    /** Only a session that has not expired by `now`. */
    readonly session: (
      tokenHash: string,
      now: number,
    ) => Effect.Effect<Option.Option<Session>, StoreError>;
    readonly delete: (tokenHash: string) => Effect.Effect<void, StoreError>;
    /**
     * Deletes the session only while it still holds `github`, byte for byte (`None`: no token),
     * in one conditional statement: whether it deleted. A check refused a token, and another may
     * have replaced it meanwhile: only the token refused ends the session.
     */
    readonly deleteIfSealed: (
      tokenHash: string,
      github: Option.Option<Sealed>,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * Deletes up to `limit` sessions expired by `now`, and up to `limit` codes and consents nobody
     * took in time with their sessions, in one batch. Call again while `remaining` is not 0.
     */
    readonly deleteExpired: (
      now: number,
      limit: number,
    ) => Effect.Effect<SweptSessions, StoreError>;
    /**
     * Holds the session until `until`, which must be after `now`, to read its installations
     * again, unless another request holds it at `now`. Whether this one got it: one conditional
     * update.
     */
    readonly claimCheck: (
      tokenHash: string,
      now: number,
      until: number,
    ) => Effect.Effect<boolean, StoreError>;
    /**
     * Saves a check's result: installations, the sliding expiry, `checkedAt`, the token. The
     * hold stays until it runs out.
     */
    readonly update: (tokenHash: string, session: Session) => Effect.Effect<void, StoreError>;

    /**
     * Marks the sign-in of `stateHash` as traded, until `expiresAt`: `true` the first time,
     * `false` ever after while it lasts. Sweeps a few expired marks as it goes.
     */
    readonly useSignIn: (
      stateHash: string,
      expiresAt: number,
      now: number,
    ) => Effect.Effect<boolean, StoreError>;

    readonly createLoginCode: (
      codeHash: string,
      code: LoginCode,
    ) => Effect.Effect<void, StoreError>;
    /**
     * Takes the code: a code works once, and a take is final. One batch: the code goes whatever
     * its state; if it expired by `now`, its session goes with it.
     */
    readonly takeLoginCode: (
      codeHash: string,
      now: number,
    ) => Effect.Effect<Taken<LoginCode>, StoreError>;
    readonly createConsent: (
      requestHash: string,
      consent: Consent,
    ) => Effect.Effect<void, StoreError>;
    /** The request, for the browser that holds `browserHash`'s secret, unexpired at `now`. */
    readonly consent: (
      requestHash: string,
      browserHash: string,
      now: number,
    ) => Effect.Effect<Option.Option<Consent>, StoreError>;
    /**
     * As `takeLoginCode`, for the browser that holds `browserHash`'s secret: another browser's
     * attempt is `Missing` and changes nothing.
     */
    readonly takeConsent: (
      requestHash: string,
      browserHash: string,
      now: number,
    ) => Effect.Effect<Taken<Consent>, StoreError>;
  }
>()("@mergeloop/workspace/Sessions") {
  static readonly layer = Layer.effect(
    Sessions,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const batch = yield* Batch;
      const github = (s: Session) =>
        Option.match(s.github, {
          onNone: () => [null, null] as const,
          onSome: (g) => [g.nonce, g.ciphertext] as const,
        });
      const checked = (tokenHash: string, s: Session) =>
        Effect.gen(function* () {
          yield* naturals({ expiresAt: s.expiresAt, checkedAt: s.checkedAt });
          if (s.kind._tag === "User") {
            for (const i of s.kind.installations) yield* naturals({ installation: i });
          }
          yield* recordFits("sessions", sessionRecord(tokenHash, s));
        });
      /** As `checked`, for an update: it writes no kind, login or avatar, so those count at their caps. */
      const checkedUpdate = (tokenHash: string, s: Session) =>
        Effect.gen(function* () {
          yield* naturals({ expiresAt: s.expiresAt, checkedAt: s.checkedAt });
          if (s.kind._tag === "User") {
            for (const i of s.kind.installations) yield* naturals({ installation: i });
          }
          const {
            kind: _kind,
            login: _login,
            avatar_url: _avatar,
            ...written
          } = sessionRecord(tokenHash, s);
          yield* recordFits("sessions", written);
        });
      const taken = <R, A>(
        rows: ReadonlyArray<R>,
        now: number,
        expiresAt: (r: R) => number,
        read: (r: R) => A,
      ): Taken<A> => {
        const [row] = rows;
        if (row === undefined) return { _tag: "Missing" };
        return expiresAt(row) > now ? { _tag: "Taken", value: read(row) } : { _tag: "Expired" };
      };

      return Sessions.of({
        create: (tokenHash, s) =>
          Effect.gen(function* () {
            yield* checked(tokenHash, s);
            const [kind, login, avatar, installations] = kindColumns(s.kind);
            const [nonce, ciphertext] = github(s);
            const userId = s.kind._tag === "User" ? (s.kind.userId ?? null) : null;
            if (userId !== null) yield* naturals({ userId });
            yield* sql`INSERT INTO sessions (token_hash, kind, login, avatar_url, installations,
                user_id, expires_at, checked_at, github_nonce, github_ciphertext)
              VALUES (${tokenHash}, ${kind}, ${login}, ${avatar}, ${installations},
                ${userId}, ${s.expiresAt}, ${s.checkedAt}, ${nonce}, ${ciphertext})`;
          }).pipe(wrap("create session")),
        session: (tokenHash, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            const rows = yield* sql<SessionRow>`SELECT kind, login, avatar_url, installations,
                user_id, expires_at, checked_at, github_nonce, github_ciphertext
              FROM sessions WHERE token_hash = ${tokenHash} AND expires_at > ${now}`;
            return rows[0] === undefined ? Option.none() : Option.some(yield* session(rows[0]));
          }).pipe(wrap("read session")),
        delete: (tokenHash) =>
          sql`DELETE FROM sessions WHERE token_hash = ${tokenHash}`.pipe(
            Effect.asVoid,
            wrap("delete session"),
          ),
        deleteIfSealed: (tokenHash, sealed) =>
          Option.match(sealed, {
            onNone: () => sql<{ token_hash: string }>`DELETE FROM sessions
              WHERE token_hash = ${tokenHash} AND github_nonce IS NULL
                AND github_ciphertext IS NULL
              RETURNING token_hash`,
            onSome: (g) => sql<{ token_hash: string }>`DELETE FROM sessions
              WHERE token_hash = ${tokenHash} AND github_nonce = ${g.nonce}
                AND github_ciphertext = ${g.ciphertext}
              RETURNING token_hash`,
          }).pipe(
            Effect.map((rows) => rows.length === 1),
            wrap("delete session if sealed"),
          ),
        deleteExpired: (now, limit) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            yield* sweepSize(limit);
            const codes = sql`SELECT rowid FROM login_codes WHERE expires_at <= ${now} LIMIT ${limit}`;
            const asks = sql`SELECT rowid FROM consents WHERE expires_at <= ${now} LIMIT ${limit}`;
            // The sessions of the codes and requests first, while those still name them.
            const due = (table: string) =>
              sql`(SELECT count(*) FROM (SELECT 1 FROM ${sql.literal(table)}
                WHERE expires_at <= ${now} LIMIT ${REMAINING_CAP}))`;
            const [ofCodes, ofAsks, codesGone, asksGone, expired, left] = yield* batch.run([
              sql<{ token_hash: string }>`DELETE FROM sessions WHERE token_hash IN
                (SELECT token_hash FROM login_codes WHERE rowid IN (${codes})) RETURNING token_hash`,
              sql<{ token_hash: string }>`DELETE FROM sessions WHERE token_hash IN
                (SELECT token_hash FROM consents WHERE rowid IN (${asks})) RETURNING token_hash`,
              sql<{
                n: number;
              }>`DELETE FROM login_codes WHERE rowid IN (${codes}) RETURNING 1 AS n`,
              sql<{ n: number }>`DELETE FROM consents WHERE rowid IN (${asks}) RETURNING 1 AS n`,
              sql<{ token_hash: string }>`DELETE FROM sessions WHERE rowid IN
                (SELECT rowid FROM sessions WHERE expires_at <= ${now} LIMIT ${limit})
                RETURNING token_hash`,
              sql<{ n: number }>`SELECT min(${due("sessions")} + ${due("login_codes")}
                + ${due("consents")}, ${REMAINING_CAP}) AS n`,
            ]);
            const sessions = ofCodes.length + ofAsks.length + expired.length;
            return {
              sessions,
              codes: codesGone.length,
              consents: asksGone.length,
              deleted: sessions + codesGone.length + asksGone.length,
              remaining: left[0]?.n ?? 0,
            };
          }).pipe(wrap("delete expired sessions")),
        claimCheck: (tokenHash, now, until) =>
          Effect.gen(function* () {
            yield* naturals({ now, until });
            if (until <= now) {
              return yield* new StoreError({
                message: `a hold until ${until} is not after ${now}`,
              });
            }
            const rows = yield* sql<{ token_hash: string }>`UPDATE sessions
              SET checking_until = ${until}
              WHERE token_hash = ${tokenHash} AND checking_until <= ${now}
              RETURNING token_hash`;
            return rows.length === 1;
          }).pipe(wrap("claim session check")),
        update: (tokenHash, s) =>
          Effect.gen(function* () {
            yield* checkedUpdate(tokenHash, s);
            const installations =
              s.kind._tag === "User" ? JSON.stringify(s.kind.installations) : "[]";
            const [nonce, ciphertext] = github(s);
            // A session gains its user's id once; one it has is never taken away.
            const userId = s.kind._tag === "User" ? (s.kind.userId ?? null) : null;
            if (userId !== null) yield* naturals({ userId });
            yield* sql`UPDATE sessions SET installations = ${installations},
                expires_at = ${s.expiresAt}, checked_at = ${s.checkedAt},
                github_nonce = ${nonce}, github_ciphertext = ${ciphertext},
                user_id = COALESCE(${userId}, user_id)
              WHERE token_hash = ${tokenHash}`;
          }).pipe(wrap("update session")),

        useSignIn: (stateHash, expiresAt, now) =>
          Effect.gen(function* () {
            yield* naturals({ expiresAt, now });
            yield* recordFits("sign_ins", { state_hash: stateHash });
            const [, inserted] = yield* batch.run([
              sql`DELETE FROM sign_ins WHERE rowid IN
                (SELECT rowid FROM sign_ins WHERE expires_at <= ${now} LIMIT ${SIGN_IN_SWEEP})`,
              sql<{ n: number }>`INSERT INTO sign_ins (state_hash, expires_at)
                VALUES (${stateHash}, ${expiresAt})
                ON CONFLICT (state_hash) DO NOTHING RETURNING 1 AS n`,
            ]);
            return (inserted as ReadonlyArray<unknown>).length > 0;
          }).pipe(wrap("use a sign-in")),

        createLoginCode: (codeHash, code) =>
          Effect.gen(function* () {
            yield* naturals({ expiresAt: code.expiresAt });
            yield* recordFits("login_codes", {
              code_hash: codeHash,
              token_hash: code.tokenHash,
              challenge: code.challenge,
              token_nonce: code.token.nonce,
              token_ciphertext: code.token.ciphertext,
            });
            yield* sql`INSERT INTO login_codes
                (code_hash, token_hash, challenge, token_nonce, token_ciphertext, expires_at)
              VALUES (${codeHash}, ${code.tokenHash}, ${code.challenge}, ${code.token.nonce},
                ${code.token.ciphertext}, ${code.expiresAt})`;
          }).pipe(wrap("create login code")),
        // Differs on purpose: Postgres deleted an expired code and left its session to wait out
        // its own expiry; here the take that finds it expired takes the session too.
        takeLoginCode: (codeHash, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            const [, rows] = yield* batch.run([
              sql`DELETE FROM sessions WHERE token_hash = (SELECT token_hash FROM login_codes
                WHERE code_hash = ${codeHash} AND expires_at <= ${now})`,
              sql<CodeRow>`DELETE FROM login_codes WHERE code_hash = ${codeHash}
                RETURNING token_hash, challenge, token_nonce, token_ciphertext, expires_at`,
            ]);
            return taken(rows, now, (r) => r.expires_at, loginCode);
          }).pipe(wrap("take login code")),
        createConsent: (requestHash, c) =>
          Effect.gen(function* () {
            yield* naturals({ expiresAt: c.expiresAt });
            yield* recordFits("consents", {
              request_hash: requestHash,
              browser_hash: c.browserHash,
              token_hash: c.tokenHash,
              token_nonce: c.token.nonce,
              token_ciphertext: c.token.ciphertext,
              client: c.client,
              login: c.login,
            });
            yield* sql`INSERT INTO consents (request_hash, browser_hash, token_hash, token_nonce,
                token_ciphertext, client, login, expires_at)
              VALUES (${requestHash}, ${c.browserHash}, ${c.tokenHash}, ${c.token.nonce},
                ${c.token.ciphertext}, ${c.client}, ${c.login}, ${c.expiresAt})`;
          }).pipe(wrap("create consent")),
        consent: (requestHash, browserHash, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            const rows = yield* sql<ConsentRow>`SELECT browser_hash, token_hash, token_nonce,
                token_ciphertext, client, login, expires_at
              FROM consents WHERE request_hash = ${requestHash} AND browser_hash = ${browserHash}
                AND expires_at > ${now}`;
            return Option.map(Option.fromNullishOr(rows[0]), consent);
          }).pipe(wrap("read consent")),
        takeConsent: (requestHash, browserHash, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            const [, rows] = yield* batch.run([
              sql`DELETE FROM sessions WHERE token_hash = (SELECT token_hash FROM consents
                WHERE request_hash = ${requestHash} AND browser_hash = ${browserHash}
                  AND expires_at <= ${now})`,
              sql<ConsentRow>`DELETE FROM consents
                WHERE request_hash = ${requestHash} AND browser_hash = ${browserHash}
                RETURNING browser_hash, token_hash, token_nonce, token_ciphertext, client, login,
                  expires_at`,
            ]);
            return taken(rows, now, (r) => r.expires_at, consent);
          }).pipe(wrap("take consent")),
      });
    }),
  );
}
