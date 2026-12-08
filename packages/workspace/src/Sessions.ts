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
import { bytesOf } from "./internal.ts";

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

type SessionRow = {
  kind: string;
  login: string | null;
  avatar_url: string | null;
  installations: string;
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
    const kind: SessionKind =
      row.kind === "user"
        ? {
            _tag: "User",
            login: row.login ?? "",
            avatarUrl: row.avatar_url ?? "",
            installations: yield* decodeInstallations(row.installations).pipe(
              Effect.mapError((cause) => new StoreError({ message: "bad installations", cause })),
            ),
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
     * Deletes the sessions expired by `now`, with the codes and consents nobody took in time and
     * their sessions: how many sessions. One batch.
     */
    readonly deleteExpired: (now: number) => Effect.Effect<number, StoreError>;
    /**
     * Holds the session until `until` to read its installations again, unless another request
     * holds it at `now`. Whether this one got it: one conditional update.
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

    readonly createLoginCode: (
      codeHash: string,
      code: LoginCode,
    ) => Effect.Effect<void, StoreError>;
    /** Deletes the code and returns it, if it has not expired by `now`: a code works once. */
    readonly takeLoginCode: (
      codeHash: string,
      now: number,
    ) => Effect.Effect<Option.Option<LoginCode>, StoreError>;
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
    /** As `consent`, and deletes it: a request is answered once. */
    readonly takeConsent: (
      requestHash: string,
      browserHash: string,
      now: number,
    ) => Effect.Effect<Option.Option<Consent>, StoreError>;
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

      return Sessions.of({
        create: (tokenHash, s) =>
          Effect.gen(function* () {
            yield* naturals({ expiresAt: s.expiresAt, checkedAt: s.checkedAt });
            const [kind, login, avatar, installations] = kindColumns(s.kind);
            const [nonce, ciphertext] = github(s);
            yield* sql`INSERT INTO sessions (token_hash, kind, login, avatar_url, installations,
                expires_at, checked_at, github_nonce, github_ciphertext)
              VALUES (${tokenHash}, ${kind}, ${login}, ${avatar}, ${installations},
                ${s.expiresAt}, ${s.checkedAt}, ${nonce}, ${ciphertext})`;
          }).pipe(wrap("create session")),
        session: (tokenHash, now) =>
          sql<SessionRow>`SELECT kind, login, avatar_url, installations, expires_at, checked_at,
              github_nonce, github_ciphertext
            FROM sessions WHERE token_hash = ${tokenHash} AND expires_at > ${now}`.pipe(
            Effect.flatMap((rows) =>
              rows[0] === undefined
                ? Effect.succeedNone
                : Effect.map(session(rows[0]), Option.some),
            ),
            wrap("read session"),
          ),
        delete: (tokenHash) =>
          sql`DELETE FROM sessions WHERE token_hash = ${tokenHash}`.pipe(
            Effect.asVoid,
            wrap("delete session"),
          ),
        deleteExpired: (now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            // SQLite has no DELETE in a WITH: the sessions go first, while the codes and
            // requests that name them are still there.
            const [gone] = yield* batch.run([
              sql<{ token_hash: string }>`DELETE FROM sessions
                WHERE expires_at <= ${now} OR token_hash IN (
                  SELECT token_hash FROM login_codes WHERE expires_at <= ${now}
                  UNION ALL SELECT token_hash FROM consents WHERE expires_at <= ${now})
                RETURNING token_hash`,
              sql`DELETE FROM login_codes WHERE expires_at <= ${now}`,
              sql`DELETE FROM consents WHERE expires_at <= ${now}`,
            ]);
            return gone.length;
          }).pipe(wrap("delete expired sessions")),
        claimCheck: (tokenHash, now, until) =>
          sql<{ token_hash: string }>`UPDATE sessions SET checking_until = ${until}
            WHERE token_hash = ${tokenHash} AND checking_until <= ${now}
            RETURNING token_hash`.pipe(
            Effect.map((rows) => rows.length === 1),
            wrap("claim session check"),
          ),
        update: (tokenHash, s) =>
          Effect.gen(function* () {
            yield* naturals({ expiresAt: s.expiresAt, checkedAt: s.checkedAt });
            const installations =
              s.kind._tag === "User" ? JSON.stringify(s.kind.installations) : "[]";
            const [nonce, ciphertext] = github(s);
            yield* sql`UPDATE sessions SET installations = ${installations},
                expires_at = ${s.expiresAt}, checked_at = ${s.checkedAt},
                github_nonce = ${nonce}, github_ciphertext = ${ciphertext}
              WHERE token_hash = ${tokenHash}`;
          }).pipe(wrap("update session")),

        createLoginCode: (codeHash, code) =>
          sql`INSERT INTO login_codes
              (code_hash, token_hash, challenge, token_nonce, token_ciphertext, expires_at)
            VALUES (${codeHash}, ${code.tokenHash}, ${code.challenge}, ${code.token.nonce},
              ${code.token.ciphertext}, ${code.expiresAt})`.pipe(
            Effect.asVoid,
            wrap("create login code"),
          ),
        // Differs on purpose: Postgres deleted an expired code too, and its session then waited
        // out its own expiry; one past its time stays for `deleteExpired`, as a consent does.
        takeLoginCode: (codeHash, now) =>
          sql<CodeRow>`DELETE FROM login_codes WHERE code_hash = ${codeHash} AND expires_at > ${now}
            RETURNING token_hash, challenge, token_nonce, token_ciphertext, expires_at`.pipe(
            Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), loginCode)),
            wrap("take login code"),
          ),
        createConsent: (requestHash, c) =>
          sql`INSERT INTO consents (request_hash, browser_hash, token_hash, token_nonce,
              token_ciphertext, client, login, expires_at)
            VALUES (${requestHash}, ${c.browserHash}, ${c.tokenHash}, ${c.token.nonce},
              ${c.token.ciphertext}, ${c.client}, ${c.login}, ${c.expiresAt})`.pipe(
            Effect.asVoid,
            wrap("create consent"),
          ),
        consent: (requestHash, browserHash, now) =>
          sql<ConsentRow>`SELECT browser_hash, token_hash, token_nonce, token_ciphertext, client,
              login, expires_at
            FROM consents WHERE request_hash = ${requestHash} AND browser_hash = ${browserHash}
              AND expires_at > ${now}`.pipe(
            Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), consent)),
            wrap("read consent"),
          ),
        // One past its time stays for `deleteExpired`, which takes its session too.
        takeConsent: (requestHash, browserHash, now) =>
          sql<ConsentRow>`DELETE FROM consents
            WHERE request_hash = ${requestHash} AND browser_hash = ${browserHash}
              AND expires_at > ${now}
            RETURNING browser_hash, token_hash, token_nonce, token_ciphertext, client, login,
              expires_at`.pipe(
            Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), consent)),
            wrap("take consent"),
          ),
      });
    }),
  );
}
