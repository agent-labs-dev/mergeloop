// Encrypted secret store service. Ported from `Vault` in `crates/store/src/vault.rs`.
// Supports Cloudflare Workers (no startup hook) via two-part key rotation:
// 1. Best-effort lazy re-seal on `get` when a row is unlabelled or sealed by a non-current key.
// 2. Bounded `rotateSweep(limit)` for a scheduled job to re-seal remaining rows in batches.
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
  type MasterKeyRing,
  open,
  parseMasterKeys,
  type Sealed,
  seal,
} from "./crypto.ts";
import {
  type SecretRowsError,
  VaultConfigError,
  type VaultCryptoError,
  type VaultDecryptError,
} from "./errors.ts";
import { apiKeySecret, CHATGPT_LOGIN, type Provider } from "./names.ts";
import { type SecretRef, SecretRows, type SecretRowsShape } from "./SecretRows.ts";
import { Scope } from "./scope.ts";

/** Non-secret metadata for a stored secret, matching `SecretStatus` in `crates/store/src/vault.rs`. */
export interface SecretStatus {
  /** The last four characters (Unicode scalar values), or a caller-supplied hint. */
  readonly hint: string;
  readonly updatedAt: string;
}

/** A row encountered during `rotateSweep` that no configured master key could open. */
export interface UnopenableSecret {
  readonly scope: Scope;
  readonly name: string;
  readonly reason: string;
}

/** Result of one bounded `rotateSweep` batch. */
export interface RotateSweepResult {
  /** Rows re-sealed under the current master key in this sweep. */
  readonly rotated: number;
  /** Rows still not sealed under the current master key after this sweep (includes unopenable rows). */
  readonly remaining: number;
  /** Rows encountered in this sweep that no configured key could open (kept intact, never deleted). */
  readonly unopenable: ReadonlyArray<UnopenableSecret>;
  /** Last row ref visited in this batch; pass as `after` on the next call to advance past unopenable rows. */
  readonly cursor: Option.Option<SecretRef>;
}

export interface VaultShape {
  /** Non-secret `keyId` of the current (first) master key used for new writes. */
  readonly currentKeyId: string;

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
   * Reads and decrypts a secret. If the row was sealed with another key or has no `key_id`
   * (imported legacy row), re-seals it under the current key on a best-effort basis without
   * failing the read.
   */
  readonly get: (
    scope: Scope,
    name: string,
  ) => Effect.Effect<
    Option.Option<Redacted.Redacted<string>>,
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
   * Decrypts a value encrypted by `seal`. Fails under another name or with a key no longer set.
   */
  readonly open: (
    name: string,
    sealed: Sealed,
  ) => Effect.Effect<Redacted.Redacted<string>, VaultCryptoError | VaultDecryptError>;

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

  /**
   * Re-seals up to `limit` rows not yet sealed under the current master key (including legacy
   * rows with `keyId: null`) and reports how many remain. Rows no configured key can open are
   * reported in `unopenable` and never deleted.
   */
  readonly rotateSweep: (
    limit: number,
    after?: SecretRef,
  ) => Effect.Effect<RotateSweepResult, VaultConfigError | VaultCryptoError | SecretRowsError>;
}

const makeVault = (keys: MasterKeyRing, rows: SecretRowsShape): VaultShape => {
  const currentKey = keys[0];

  const setWithHint: VaultShape["setWithHint"] = (scope, name, value, hint) =>
    Effect.gen(function* () {
      const sealed = yield* seal(currentKey, scope, name, value);
      yield* rows.put({
        scope,
        name,
        nonce: sealed.nonce,
        ciphertext: sealed.ciphertext,
        hint,
        keyId: currentKey.id,
      });
    });

  const status: VaultShape["status"] = (scope, name) =>
    Effect.map(rows.get(scope, name), (maybeRow) =>
      Option.map(maybeRow, (row) => ({
        hint: row.hint,
        updatedAt: row.updatedAt,
      })),
    );

  return Vault.of({
    currentKeyId: currentKey.id,

    set: (scope, name, value) => {
      const plain = Redacted.isRedacted(value) ? Redacted.value(value) : value;
      return setWithHint(scope, name, value, hintOf(plain));
    },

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

        const needsReseal =
          !opened.isCurrent ||
          row.keyId === null ||
          !constantTimeEqualStrings(row.keyId, currentKey.id);

        if (needsReseal) {
          // Best-effort lazy re-seal: never fail the read if the write fails.
          yield* Effect.gen(function* () {
            const resealed = yield* seal(currentKey, scope, name, opened.plaintext);
            yield* rows.replaceCiphertext({
              scope,
              name,
              expectedCiphertext: row.ciphertext,
              nonce: resealed.nonce,
              ciphertext: resealed.ciphertext,
              keyId: currentKey.id,
            });
          }).pipe(Effect.ignore);
        }

        return Option.some(opened.plaintext);
      }),

    seal: (name, value) => seal(currentKey, Scope.instance, name, value),

    open: (name, sealed) =>
      Effect.map(open(keys, Scope.instance, name, sealed), (opened) => opened.plaintext),

    status,

    hasModelKey: (scope, provider) =>
      Effect.gen(function* () {
        if (provider === "openai" && Option.isSome(yield* status(scope, CHATGPT_LOGIN))) {
          return true;
        }
        return Option.isSome(yield* status(scope, apiKeySecret(provider)));
      }),

    delete: (scope, name) => rows.delete(scope, name),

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
            remaining: page.total,
            unopenable: [],
            cursor: Option.none(),
          };
        }

        let rotated = 0;
        let concurrentChanges = 0;
        const unopenable: Array<UnopenableSecret> = [];
        let lastRef: SecretRef | undefined;

        for (const row of page.rows) {
          lastRef = { scope: row.scope, name: row.name };
          const opened = yield* Effect.result(
            open(
              keys,
              row.scope,
              row.name,
              { nonce: row.nonce, ciphertext: row.ciphertext },
              row.keyId,
            ),
          );
          if (Result.isFailure(opened)) {
            unopenable.push({
              scope: row.scope,
              name: row.name,
              reason: opened.failure.message,
            });
            continue;
          }
          const resealed = yield* seal(currentKey, row.scope, row.name, opened.success.plaintext);
          const replaced = yield* rows.replaceCiphertext({
            scope: row.scope,
            name: row.name,
            expectedCiphertext: row.ciphertext,
            nonce: resealed.nonce,
            ciphertext: resealed.ciphertext,
            keyId: currentKey.id,
          });
          if (replaced) {
            rotated += 1;
          } else {
            concurrentChanges += 1;
          }
        }

        const remaining =
          concurrentChanges > 0
            ? (yield* rows.listUnrotated(currentKey.id, 0)).total
            : Math.max(0, page.total - rotated);

        return {
          rotated,
          remaining,
          unopenable,
          cursor: lastRef === undefined ? Option.none() : Option.some(lastRef),
        };
      }),
  });
};

export class Vault extends Context.Service<Vault, VaultShape>()("@mergeloop/vault/Vault") {
  /** Constructs a `Vault` from pre-imported master keys and a `SecretRows` implementation. */
  static readonly make = makeVault;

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
