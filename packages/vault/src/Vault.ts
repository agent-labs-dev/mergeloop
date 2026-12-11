// Encrypted secret store service. Ported from `Vault` in `crates/store/src/vault.rs`.
// Designed for Cloudflare Workers (no startup hook):
// - Reads (`get`) NEVER write inline and NEVER move rows sealed by a configured key. Only rows
//   missing a valid configured `key_id` (imported legacy rows with `keyId: null` or an unconfigured
//   / mismatched `keyId`) return an optional `reseal` effect the caller may run after responding.
// - Key rotation across the `secrets` table is `rotateSweep`'s job alone, in bounded batches.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { loadMasterKeys } from "./config.ts";
import {
  constantTimeEqualStrings,
  hintOf,
  keyedDigest,
  type MasterKeyRing,
  type Opened,
  open,
  parseMasterKeys,
  type Sealed,
  seal,
} from "./crypto.ts";
import {
  type SecretRowsError,
  VaultConfigError,
  VaultCryptoError,
  type VaultDecryptError,
} from "./errors.ts";
import { apiKeySecret, CHATGPT_LOGIN, type Provider } from "./names.ts";
import { type SecretCursor, SecretRows, type SecretRowsShape } from "./SecretRows.ts";
import { Scope } from "./scope.ts";

/** Non-secret metadata for a stored secret, matching `SecretStatus` in `crates/store/src/vault.rs`. */
export interface SecretStatus {
  /** The last four characters (Unicode scalar values), or a caller-supplied hint. */
  readonly hint: string;
  readonly updatedAt: string;
}

/** Result of running a deferred `SecretRead.reseal` effect after responding. */
export type ResealOutcome =
  | { readonly _tag: "Resealed"; readonly keyId: string }
  /** Row was concurrently updated or deleted before CAS could apply (no lost update). */
  | { readonly _tag: "Skipped" }
  /** Re-seal failed; reported as a typed result so callers can log/observe it. */
  | { readonly _tag: "Failed"; readonly error: VaultCryptoError | SecretRowsError };

/** Value returned by `Vault.get`, separating the read from any optional post-response re-seal. */
export interface SecretRead {
  readonly value: Redacted.Redacted<string>;
  /** The `keyId` of the master key that authenticated and decrypted this row. */
  readonly keyId: string;
  /** Whether the current (first) master key in the ring opened this row. */
  readonly isCurrent: boolean;
  /**
   * The row as read, for `deleteIf` and `setWithHintReplacing`: a write since, a re-seal among
   * them, makes it stale.
   */
  readonly version: Uint8Array;
  /**
   * Present ONLY when the stored row had `keyId === null` or a `keyId` not naming the configured
   * key that opened it. Never present for rows already labelled with any configured key (moving
   * rows between configured keys is `rotateSweep`'s job alone).
   *
   * Run after responding (e.g. via `ctx.waitUntil` on Workers) so recording `key_id` never delays
   * or fails the read, and inspect the returned `ResealOutcome` to observe failures.
   */
  readonly reseal: Option.Option<Effect.Effect<ResealOutcome>>;
}

/** A row encountered during `rotateSweep` that could not be parsed or opened by any configured key. */
export interface UnopenableSecret {
  readonly scopeKey: string;
  readonly name: string;
  readonly reason: string;
}

/** Result of one bounded `rotateSweep` batch. */
export interface RotateSweepResult {
  /** Rows re-sealed under the current master key in this batch. */
  readonly rotated: number;
  /**
   * Unvisited unrotated rows remaining after this batch (excludes rows already inspected and
   * reported as unopenable in this pass). Guaranteed to reach `0` as the caller advances `cursor`.
   */
  readonly remaining: number;
  /** `true` when no unvisited unrotated rows remain in this pass (`remaining === 0`). */
  readonly done: boolean;
  /** Number of rows in this batch that could not be opened (`unopenable.length`). */
  readonly unopenableCount: number;
  /** Rows in this batch that no configured key could open (or whose scope key is invalid); kept intact, never deleted. */
  readonly unopenable: ReadonlyArray<UnopenableSecret>;
  /** Position at the end of this batch; pass as `after` on the next call while `!done`. */
  readonly cursor: Option.Option<SecretCursor>;
}

export interface VaultShape {
  /** Non-secret `keyId` of the current (first) master key used for new writes. */
  readonly currentKeyId: string;

  /**
   * A name for `data` under `label` that only this deployment can compute: an HMAC under a key
   * derived from the current master key, 32 hex digits. A key rotation changes every name.
   */
  readonly keyedDigest: (label: string, data: string) => Effect.Effect<string, VaultCryptoError>;

  /** Encrypts and stores a secret, computing `hint` from its last 4 Unicode scalar values. */
  readonly set: (
    scope: Scope,
    name: string,
    value: string | Redacted.Redacted<string>,
  ) => Effect.Effect<void, VaultCryptoError | SecretRowsError>;

  /** Like `set`, with an explicit `hint` for a value whose tail says nothing. */
  readonly setWithHint: (
    scope: Scope,
    name: string,
    value: string | Redacted.Redacted<string>,
    hint: string,
  ) => Effect.Effect<void, VaultCryptoError | SecretRowsError>;

  /**
   * As `set`, only if no secret of that name is stored, in one atomic write: `true` iff this call
   * stored it. Of two at once, one stores and the other is told it did not.
   */
  readonly setIfAbsent: (
    scope: Scope,
    name: string,
    value: string | Redacted.Redacted<string>,
  ) => Effect.Effect<boolean, VaultCryptoError | SecretRowsError>;

  /**
   * Reads and decrypts a secret without performing any inline write.
   * Returns `reseal: Some(effect)` ONLY if the row had `keyId === null` or an unconfigured /
   * mismatched `keyId`; rows sealed by any configured key return `reseal: None`.
   */
  readonly get: (
    scope: Scope,
    name: string,
  ) => Effect.Effect<
    Option.Option<SecretRead>,
    VaultCryptoError | VaultDecryptError | SecretRowsError
  >;

  /**
   * Encrypts a value kept outside the `secrets` table, such as a session's GitHub token or
   * OAuth consent/login-code token. Bound to `Scope.instance` and `name`.
   */
  readonly seal: (
    name: string,
    value: string | Redacted.Redacted<string>,
  ) => Effect.Effect<Sealed, VaultCryptoError>;

  /**
   * Decrypts a value encrypted by `seal`, returning the plaintext together with `keyId` and
   * `isCurrent` so auth code can re-seal when opened by a non-current key.
   * Fails under another name or with a key no longer set.
   */
  readonly open: (
    name: string,
    sealed: Sealed,
  ) => Effect.Effect<Opened, VaultCryptoError | VaultDecryptError>;

  /** Non-secret status (`hint`, `updatedAt`) for a stored secret, without decrypting it. */
  readonly status: (
    scope: Scope,
    name: string,
  ) => Effect.Effect<Option.Option<SecretStatus>, SecretRowsError>;

  /**
   * Whether `scope` has what the agent calls `provider`'s models with: its API key, or for
   * OpenAI a ChatGPT login, which a job prefers.
   */
  readonly hasModelKey: (
    scope: Scope,
    provider: Provider,
  ) => Effect.Effect<boolean, SecretRowsError>;

  readonly delete: (scope: Scope, name: string) => Effect.Effect<void, SecretRowsError>;

  /** Deletes the secret only while it is the one read as `version`: `true` iff deleted. */
  readonly deleteIf: (
    scope: Scope,
    name: string,
    version: Uint8Array,
  ) => Effect.Effect<boolean, SecretRowsError>;

  /**
   * As `setWithHint`, and deletes the secret `replaced.name` of the same scope, in one atomic
   * write, only while that one is the one read as `replaced.version`; else nothing changes.
   * `true` iff it wrote.
   */
  readonly setWithHintReplacing: (
    scope: Scope,
    name: string,
    value: string | Redacted.Redacted<string>,
    hint: string,
    replaced: { readonly name: string; readonly version: Uint8Array },
  ) => Effect.Effect<boolean, VaultCryptoError | SecretRowsError>;

  /**
   * Re-seals up to `limit` rows in the `secrets` table not yet sealed under the current master key
   * (including legacy rows with `keyId: null`). Pass `Option.getOrUndefined(result.cursor)` as
   * `after` until `result.done` is `true`; termination is guaranteed even when unopenable rows
   * exist. Unopenable rows (including rows whose scope key is invalid or exceeds `2^53 - 1`) are
   * reported in `unopenable` / `unopenableCount` and never deleted.
   *
   * Operator rule — `done: true` does NOT mean `<old>` can be removed immediately:
   * `rotateSweep` covers only the `secrets` table, not values sealed into sessions, login codes,
   * or consents with `Vault.seal`. Once every running Worker uses `<new>` first and `rotateSweep`
   * reports `done: true`, keep `<old>` in `MERGELOOP_SECRET_KEY` for at least **65 minutes
   * (3,900 s)** — the longest code/consent lifetime (`CONSENT = 300 s` / 5 min in
   * `crates/web/src/oauth.rs`; `LOGIN_CODE = 120 s` / 2 min in `crates/web/src/auth.rs`) plus one
   * session re-check interval (`RECHECK = 3,600 s` / 1 h in `crates/web/src/auth.rs`) — so in-flight
   * codes/consents expire and active sessions re-seal on their hourly check (or wait up to
   * `MAX_STALE = 8 h` if tolerating a GitHub outage; sessions idle up to `USER_SESSION = 30 d`
   * sign out when `<old>` is dropped).
   */
  readonly rotateSweep: (
    limit: number,
    after?: SecretCursor,
  ) => Effect.Effect<RotateSweepResult, VaultConfigError | VaultCryptoError | SecretRowsError>;
}

const makeVault = (keys: MasterKeyRing, rows: SecretRowsShape): VaultShape => {
  const currentKey = keys[0];

  const isConfiguredKeyId = (id: string): boolean =>
    keys.some((k) => constantTimeEqualStrings(k.id, id));

  /** The row a secret is stored as: sealed under the current key, labelled with it. */
  const sealedRow = (
    scope: Scope,
    name: string,
    value: string | Redacted.Redacted<string>,
    hint: string,
  ) =>
    Effect.gen(function* () {
      if (!hint.isWellFormed()) {
        return yield* new VaultCryptoError({
          message: `hint for ${name} is not well-formed UTF-16`,
          name,
        });
      }
      const sealed = yield* seal(currentKey, scope, name, value);
      return {
        scope,
        name,
        nonce: sealed.nonce,
        ciphertext: sealed.ciphertext,
        hint,
        keyId: currentKey.id,
      };
    });

  const setWithHint: VaultShape["setWithHint"] = (scope, name, value, hint) =>
    Effect.flatMap(sealedRow(scope, name, value, hint), rows.put);

  /** The plaintext and its hint, refused unless well-formed. */
  const plainHint = (
    name: string,
    value: string | Redacted.Redacted<string>,
  ): Effect.Effect<string, VaultCryptoError> => {
    const plain = Redacted.isRedacted(value) ? Redacted.value(value) : value;
    return plain.isWellFormed()
      ? Effect.succeed(hintOf(plain))
      : Effect.fail(
          new VaultCryptoError({
            message: `plaintext for ${name} is not well-formed UTF-16`,
            name,
          }),
        );
  };

  const status: VaultShape["status"] = (scope, name) =>
    Effect.map(rows.get(scope, name), (maybeRow) =>
      Option.map(maybeRow, (row) => ({
        hint: row.hint,
        updatedAt: row.updatedAt,
      })),
    );

  return Vault.of({
    currentKeyId: currentKey.id,
    keyedDigest: (label, data) => keyedDigest(currentKey, label, data),

    set: (scope, name, value) =>
      Effect.flatMap(plainHint(name, value), (hint) => setWithHint(scope, name, value, hint)),

    setIfAbsent: (scope, name, value) =>
      plainHint(name, value).pipe(
        Effect.flatMap((hint) => sealedRow(scope, name, value, hint)),
        Effect.flatMap(rows.putIfAbsent),
      ),

    setWithHint,

    get: (scope, name) =>
      Effect.gen(function* () {
        const maybeRow = yield* rows.get(scope, name);
        if (Option.isNone(maybeRow)) {
          return Option.none();
        }
        const row = maybeRow.value;
        const opened = yield* open(
          keys,
          scope,
          name,
          { nonce: row.nonce, ciphertext: row.ciphertext },
          row.keyId,
        );

        // Re-seal on read ONLY when `key_id` is missing, unconfigured, or does not match the
        // configured key that opened the row. Rows accurately labelled with any configured key
        // (including an old key during rolling deploys) are never rewritten by reads.
        const needsIdRecord =
          row.keyId === null ||
          !isConfiguredKeyId(row.keyId) ||
          !constantTimeEqualStrings(row.keyId, opened.keyId);

        const reseal: Option.Option<Effect.Effect<ResealOutcome>> = needsIdRecord
          ? Option.some(
              Effect.gen(function* () {
                const resealed = yield* seal(currentKey, scope, name, opened.value);
                const replaced = yield* rows.replaceCiphertext({
                  scope,
                  name,
                  // Compare against the nonce/ciphertext captured when `get` read the row so a
                  // concurrent `set` cannot be overwritten (no lost update).
                  expectedNonce: row.nonce,
                  expectedCiphertext: row.ciphertext,
                  nonce: resealed.nonce,
                  ciphertext: resealed.ciphertext,
                  keyId: currentKey.id,
                });
                return replaced
                  ? ({ _tag: "Resealed", keyId: currentKey.id } as const)
                  : ({ _tag: "Skipped" } as const);
              }).pipe(
                Effect.result,
                Effect.map(
                  (res): ResealOutcome =>
                    Result.isSuccess(res)
                      ? res.success
                      : ({ _tag: "Failed", error: res.failure } as const),
                ),
              ),
            )
          : Option.none();

        return Option.some({
          value: opened.value,
          keyId: opened.keyId,
          isCurrent: opened.isCurrent,
          version: new Uint8Array(row.nonce),
          reseal,
        });
      }),

    seal: (name, value) => seal(currentKey, Scope.instance, name, value),

    open: (name, sealed) => open(keys, Scope.instance, name, sealed),

    status,

    hasModelKey: (scope, provider) =>
      Effect.gen(function* () {
        if (provider === "openai" && Option.isSome(yield* status(scope, CHATGPT_LOGIN))) {
          return true;
        }
        return Option.isSome(yield* status(scope, apiKeySecret(provider)));
      }),

    delete: (scope, name) => rows.delete(scope, name),

    deleteIf: (scope, name, version) => rows.deleteIf(scope, name, version),

    setWithHintReplacing: (scope, name, value, hint, replaced) =>
      Effect.flatMap(sealedRow(scope, name, value, hint), (row) =>
        rows.putReplacing(row, { name: replaced.name, expectedNonce: replaced.version }),
      ),

    rotateSweep: (limit, after) =>
      Effect.gen(function* () {
        if (!Number.isSafeInteger(limit) || limit < 0) {
          return yield* new VaultConfigError({
            message: "rotateSweep limit must be a non-negative integer",
          });
        }
        const page = yield* rows.listUnrotated(currentKey.id, limit, after);
        if (limit === 0 || page.rows.length === 0) {
          return {
            rotated: 0,
            remaining: page.remaining,
            done: page.remaining === 0,
            unopenableCount: 0,
            unopenable: [],
            cursor: limit === 0 && after !== undefined ? Option.some(after) : Option.none(),
          };
        }

        let rotated = 0;
        const unopenable: Array<UnopenableSecret> = [];
        let lastCursor: SecretCursor | undefined;

        for (const row of page.rows) {
          lastCursor = { scopeKey: row.scopeKey, name: row.name };

          const parsedScope = yield* Effect.result(Scope.fromKey(row.scopeKey));
          if (Result.isFailure(parsedScope)) {
            unopenable.push({
              scopeKey: row.scopeKey,
              name: row.name,
              reason: parsedScope.failure.message,
            });
            continue;
          }
          const scope = parsedScope.success;

          const opened = yield* Effect.result(
            open(
              keys,
              scope,
              row.name,
              { nonce: row.nonce, ciphertext: row.ciphertext },
              row.keyId,
            ),
          );
          if (Result.isFailure(opened)) {
            unopenable.push({
              scopeKey: row.scopeKey,
              name: row.name,
              reason: opened.failure.message,
            });
            continue;
          }
          const resealed = yield* seal(currentKey, scope, row.name, opened.success.value);
          const replaced = yield* rows.replaceCiphertext({
            scope,
            name: row.name,
            expectedNonce: row.nonce,
            expectedCiphertext: row.ciphertext,
            nonce: resealed.nonce,
            ciphertext: resealed.ciphertext,
            keyId: currentKey.id,
          });
          if (replaced) {
            rotated += 1;
          }
        }

        return {
          rotated,
          remaining: page.remaining,
          done: page.remaining === 0,
          unopenableCount: unopenable.length,
          unopenable,
          cursor: lastCursor === undefined ? Option.none() : Option.some(lastCursor),
        };
      }),
  });
};

export class Vault extends Context.Service<Vault, VaultShape>()("@mergeloop/vault/Vault") {
  /**
   * Production layer: loads `MERGELOOP_SECRET_KEY` via Effect's `Config` as a redacted value,
   * validates and imports all keys, and binds to the `SecretRows` port.
   */
  static readonly layer: Layer.Layer<Vault, VaultConfigError | VaultCryptoError, SecretRows> =
    Layer.effect(
      Vault,
      Effect.gen(function* () {
        const keys = yield* loadMasterKeys;
        const rows = yield* SecretRows;
        return makeVault(keys, rows);
      }),
    );

  /** Builds a `Vault` layer directly from a redacted (or raw) comma-separated key string. */
  static readonly layerFromKeys = (
    keys: Redacted.Redacted<string> | string,
  ): Layer.Layer<Vault, VaultConfigError | VaultCryptoError, SecretRows> =>
    Layer.effect(
      Vault,
      Effect.gen(function* () {
        const ring = yield* parseMasterKeys(keys);
        const rows = yield* SecretRows;
        return makeVault(ring, rows);
      }),
    );
}
