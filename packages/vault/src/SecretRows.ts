// Storage port for encrypted secret rows, plus an in-memory implementation for tests.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { constantTimeEqual, constantTimeEqualStrings } from "./crypto.ts";
import type { SecretRowsError } from "./errors.ts";
import { Scope } from "./scope.ts";

/** Identifies one row in the secrets table. */
export interface SecretRef {
  readonly scope: Scope;
  readonly name: string;
}

/** An encrypted secret row as kept in storage. */
export interface SecretRow {
  readonly scope: Scope;
  readonly name: string;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly hint: string;
  /** RFC 3339 in UTC (`YYYY-MM-DDTHH:MM:SS.sssZ`), set by the store on write. */
  readonly updatedAt: string;
  /**
   * Short stable identifier of the master key that sealed this row.
   * `null` for rows imported from production (Rust/Postgres) before `key_id` existed.
   */
  readonly keyId: string | null;
}

/** Input to `SecretRows.put`: everything except `updatedAt`, which the store sets on write. */
export interface SecretRowWrite {
  readonly scope: Scope;
  readonly name: string;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly hint: string;
  readonly keyId: string;
}

/** Conditional ciphertext replacement used during lazy and sweep key rotation. */
export interface ReplaceCiphertextParams {
  readonly scope: Scope;
  readonly name: string;
  readonly expectedCiphertext: Uint8Array;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly keyId: string;
}

/** Result of listing rows not yet sealed under the current master key. */
export interface UnrotatedPage {
  /** Up to `limit` rows whose `keyId` is `null` or differs from `currentKeyId`, ordered by `(scope, name)`. */
  readonly rows: ReadonlyArray<SecretRow>;
  /** Total rows in the store whose `keyId` is `null` or differs from `currentKeyId`. */
  readonly total: number;
}

export interface SecretRowsShape {
  readonly get: (
    scope: Scope,
    name: string,
  ) => Effect.Effect<Option.Option<SecretRow>, SecretRowsError>;
  readonly put: (row: SecretRowWrite) => Effect.Effect<void, SecretRowsError>;
  readonly delete: (scope: Scope, name: string) => Effect.Effect<void, SecretRowsError>;
  /**
   * Replaces `nonce`, `ciphertext`, and `keyId` while preserving `hint` and `updatedAt`, only if
   * the stored `ciphertext` still equals `expectedCiphertext`. Returns whether a row was updated.
   */
  readonly replaceCiphertext: (
    params: ReplaceCiphertextParams,
  ) => Effect.Effect<boolean, SecretRowsError>;
  /**
   * Lists up to `limit` rows whose `keyId` is `null` or differs from `currentKeyId`, ordered by
   * `(Scope.key(scope), name)` in code-point order, plus the total count of such rows.
   * When `after` is given, only rows strictly after `(Scope.key(after.scope), after.name)` are
   * returned in `rows` (while `total` remains the total count of unrotated rows).
   */
  readonly listUnrotated: (
    currentKeyId: string,
    limit: number,
    after?: SecretRef,
  ) => Effect.Effect<UnrotatedPage, SecretRowsError>;
}

/** Storage port for encrypted secret rows; database backends implement this service. */
export class SecretRows extends Context.Service<SecretRows, SecretRowsShape>()(
  "@mergeloop/vault/SecretRows",
) {
  /** Fresh in-memory `SecretRows` layer for tests. */
  static readonly memory = (): Layer.Layer<SecretRows> =>
    Layer.sync(SecretRows, () => makeInMemorySecretRows().service);
}

/** Code-point comparison matching Rust/UTF-8 `ORDER BY scope, name`. */
const compareCodePoints = (a: string, b: string): number => {
  const as = Array.from(a);
  const bs = Array.from(b);
  const n = Math.min(as.length, bs.length);
  for (let i = 0; i < n; i++) {
    const d = (as[i]?.codePointAt(0) ?? 0) - (bs[i]?.codePointAt(0) ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return as.length < bs.length ? -1 : as.length > bs.length ? 1 : 0;
};

const compareRowKey = (aScope: string, aName: string, bScope: string, bName: string): number => {
  const s = compareCodePoints(aScope, bScope);
  return s !== 0 ? s : compareCodePoints(aName, bName);
};

const cloneRow = (row: SecretRow): SecretRow => ({
  scope: row.scope,
  name: row.name,
  nonce: new Uint8Array(row.nonce),
  ciphertext: new Uint8Array(row.ciphertext),
  hint: row.hint,
  updatedAt: row.updatedAt,
  keyId: row.keyId,
});

const mapKey = (scope: Scope, name: string): string => `${Scope.key(scope)}\0${name}`;

/** Handle for an in-memory `SecretRows` instance, exposing direct row inspection/seeding for tests. */
export interface InMemorySecretRows {
  readonly service: SecretRowsShape;
  readonly layer: Layer.Layer<SecretRows>;
  /** Direct raw map access for test setup (e.g. seeding legacy rows with `keyId: null`). */
  readonly seed: (row: SecretRow) => void;
  readonly inspect: (scope: Scope, name: string) => SecretRow | undefined;
  readonly all: () => ReadonlyArray<SecretRow>;
  readonly clear: () => void;
}

/** Creates an in-memory `SecretRows` implementation backed by a `Map`. */
export const makeInMemorySecretRows = (options?: {
  readonly onReplaceCiphertext?: (
    params: ReplaceCiphertextParams,
  ) => Effect.Effect<boolean, SecretRowsError> | undefined;
}): InMemorySecretRows => {
  const store = new Map<string, SecretRow>();

  const service: SecretRowsShape = {
    get: (scope, name) =>
      Effect.sync(() => {
        const found = store.get(mapKey(scope, name));
        return found === undefined ? Option.none() : Option.some(cloneRow(found));
      }),

    put: (row) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        store.set(mapKey(row.scope, row.name), {
          scope: row.scope,
          name: row.name,
          nonce: new Uint8Array(row.nonce),
          ciphertext: new Uint8Array(row.ciphertext),
          hint: row.hint,
          updatedAt: new Date(now).toISOString(),
          keyId: row.keyId,
        });
      }),

    delete: (scope, name) =>
      Effect.sync(() => {
        store.delete(mapKey(scope, name));
      }),

    replaceCiphertext: (params) => {
      const override = options?.onReplaceCiphertext?.(params);
      if (override !== undefined) return override;
      return Effect.sync(() => {
        const key = mapKey(params.scope, params.name);
        const existing = store.get(key);
        if (existing === undefined) return false;
        if (!constantTimeEqual(existing.ciphertext, params.expectedCiphertext)) {
          return false;
        }
        store.set(key, {
          ...existing,
          nonce: new Uint8Array(params.nonce),
          ciphertext: new Uint8Array(params.ciphertext),
          keyId: params.keyId,
        });
        return true;
      });
    },

    listUnrotated: (currentKeyId, limit, after) =>
      Effect.sync(() => {
        const unrotated: Array<SecretRow> = [];
        for (const row of store.values()) {
          if (row.keyId === null || !constantTimeEqualStrings(row.keyId, currentKeyId)) {
            unrotated.push(row);
          }
        }
        unrotated.sort((a, b) =>
          compareRowKey(Scope.key(a.scope), a.name, Scope.key(b.scope), b.name),
        );
        const total = unrotated.length;
        const cap = Math.max(0, limit);
        const afterScope = after !== undefined ? Scope.key(after.scope) : undefined;
        const filtered =
          after !== undefined && afterScope !== undefined
            ? unrotated.filter(
                (r) => compareRowKey(Scope.key(r.scope), r.name, afterScope, after.name) > 0,
              )
            : unrotated;
        return {
          rows: filtered.slice(0, cap).map(cloneRow),
          total,
        };
      }),
  };

  return {
    service,
    layer: Layer.succeed(SecretRows, service),
    seed: (row) => {
      store.set(mapKey(row.scope, row.name), cloneRow(row));
    },
    inspect: (scope, name) => {
      const found = store.get(mapKey(scope, name));
      return found === undefined ? undefined : cloneRow(found);
    },
    all: () => Array.from(store.values(), cloneRow),
    clear: () => {
      store.clear();
    },
  };
};
