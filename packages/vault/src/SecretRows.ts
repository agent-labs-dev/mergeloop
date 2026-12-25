// Storage port for encrypted secret rows, plus an in-memory implementation for tests.
//
// Implementer contract (e.g. Cloudflare D1 / SQLite, single statements or atomic `D1.batch`,
// 100-bound-parameter limit):
// - `put` MUST write `nonce`, `ciphertext`, `key_id`, `hint`, and `updated_at` in ONE atomic
//   statement, always writing `nonce`, `ciphertext`, and `key_id` together. Updating `key_id`
//   separately from `nonce`/`ciphertext` could leave a row labelled with the current key while
//   still sealed by an old key, making it invisible to `rotateSweep` and permanently lost once
//   the old key is dropped.
// - `putIfAbsent` MUST insert the row only when no row of its `(scope, name)` exists, in ONE atomic
//   statement (e.g. `INSERT ... ON CONFLICT DO NOTHING RETURNING`), returning `true` iff it wrote:
//   two racers for one name never both see `true`, and the loser never overwrites the winner.
// - `replaceCiphertext` MUST be a single atomic compare-and-swap statement updating `nonce`,
//   `ciphertext`, and `key_id` together while preserving `hint` and `updated_at`, returning `true`
//   only if the row matched and was updated (e.g. `meta.changes === 1` on D1). Implementers may
//   compare on the 12-byte `expectedNonce` (equivalent to comparing `expectedCiphertext` because
//   every seal draws a fresh 96-bit CSPRNG nonce, and cheaper / smaller bound parameter on D1) or
//   on `expectedCiphertext`.
// - `deleteIf` MUST delete the row only while its `nonce` is `expectedNonce`, in ONE atomic
//   statement, returning `true` iff it deleted it.
// - `putReplacing` MUST, atomically (one statement, or `D1.batch`'s one transaction), write `row`
//   in place of the row `replaced` names in the same scope, only while that row's `nonce` is
//   `replaced.expectedNonce`; otherwise change nothing. `true` iff it wrote. When the two names
//   are one, it is a compare-and-swap of that row; when they differ, the replaced row is gone
//   after, and any row of `row`'s name written over.
// - `deleteIf` and `putReplacing` refuse a scope `Scope.fromKey` cannot read back, and a row
//   past `SECRET_ROW_CAPS`, as the workspace database's does: the in-memory rows below check both,
//   and a table in `packages/workspace/test/secretWrites.test.ts` holds the two to one behaviour.
// - `listUnrotated` MUST page rows where `key_id IS NULL OR key_id != currentKeyId` ordered by
//   `(scope, name)` in Unicode code-point / UTF-8 byte order (SQLite `BINARY` collation), strictly
//   after `after` when given, and return raw `scopeKey` strings without parsing them so a single
//   unparseable or out-of-range (`> 2^53 - 1`) scope row cannot stall a page.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { constantTimeEqual, constantTimeEqualStrings } from "./crypto.ts";
import { SecretRowsError } from "./errors.ts";
import { Scope } from "./scope.ts";

/** Cursor identifying a row's position in `(scopeKey, name)` order. */
export interface SecretCursor {
  /** Raw stored scope string (e.g. `"instance"` or `"installation:7"`). */
  readonly scopeKey: string;
  readonly name: string;
}

/** An encrypted secret row as kept in storage (fetched by parsed `Scope` and `name`). */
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

/**
 * Row returned by `listUnrotated`: carries the raw `scopeKey` string so `rotateSweep` parses
 * `Scope.fromKey` per row and a single corrupt or `> 2^53 - 1` scope row cannot abort the page.
 */
export interface UnrotatedSecretRow {
  readonly scopeKey: string;
  readonly name: string;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly hint: string;
  readonly updatedAt: string;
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

/**
 * Atomic compare-and-swap ciphertext replacement used during lazy id-recording and `rotateSweep`.
 * Both `expectedNonce` (12 bytes) and `expectedCiphertext` come from the row read before sealing;
 * database implementers (e.g. Cloudflare D1) may guard the `UPDATE ... WHERE` on `nonce = ?`
 * (equivalent and cheaper) or on `ciphertext = ?`.
 */
export interface ReplaceCiphertextParams {
  readonly scope: Scope;
  readonly name: string;
  readonly expectedNonce: Uint8Array;
  readonly expectedCiphertext: Uint8Array;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly keyId: string;
}

/** Result of listing one bounded page of rows not yet sealed under the current master key. */
export interface UnrotatedPage {
  /**
   * Up to `limit` rows strictly after `after` whose `keyId` is `null` or differs from
   * `currentKeyId`, ordered by `(scopeKey, name)` in code-point order.
   */
  readonly rows: ReadonlyArray<UnrotatedSecretRow>;
  /**
   * Number of unrotated rows strictly after the last row in `rows` (or strictly after `after` when
   * `rows` is empty, e.g. `limit === 0`). Zero means this page reached the end of the sweep.
   */
  readonly remaining: number;
}

export interface SecretRowsShape {
  readonly get: (
    scope: Scope,
    name: string,
  ) => Effect.Effect<Option.Option<SecretRow>, SecretRowsError>;

  /**
   * Upserts the row in ONE atomic statement, writing `nonce`, `ciphertext`, `key_id`, `hint`, and
   * `updated_at` together.
   */
  readonly put: (row: SecretRowWrite) => Effect.Effect<void, SecretRowsError>;

  /**
   * Inserts the row in ONE atomic statement only if none of its `(scope, name)` exists. `true`
   * iff this call wrote it; an existing row is left exactly as it was.
   */
  readonly putIfAbsent: (row: SecretRowWrite) => Effect.Effect<boolean, SecretRowsError>;

  readonly delete: (scope: Scope, name: string) => Effect.Effect<void, SecretRowsError>;

  /** Deletes the row only while its nonce is `expectedNonce`: `true` iff this call deleted it. */
  readonly deleteIf: (
    scope: Scope,
    name: string,
    expectedNonce: Uint8Array,
  ) => Effect.Effect<boolean, SecretRowsError>;

  /**
   * Writes `row` and deletes the row named `replaced.name` in its scope, together, only while
   * that row's nonce is `replaced.expectedNonce`; else changes nothing. `true` iff it wrote.
   */
  readonly putReplacing: (
    row: SecretRowWrite,
    replaced: { readonly name: string; readonly expectedNonce: Uint8Array },
  ) => Effect.Effect<boolean, SecretRowsError>;

  /**
   * Single atomic compare-and-swap statement: updates `nonce`, `ciphertext`, and `key_id` together
   * while preserving `hint` and `updated_at`, only if the stored row still matches `expectedNonce`
   * / `expectedCiphertext`. Returns `true` iff the row matched and was replaced.
   */
  readonly replaceCiphertext: (
    params: ReplaceCiphertextParams,
  ) => Effect.Effect<boolean, SecretRowsError>;

  /**
   * Lists up to `limit` rows where `key_id IS NULL OR key_id != currentKeyId`, strictly after
   * `after` (`(scope, name) > (after.scopeKey, after.name)` in code-point / `BINARY` order),
   * along with `remaining`: how many such rows exist strictly after the returned `rows`.
   * Must return raw `scopeKey` strings without failing the page on invalid scope values.
   */
  readonly listUnrotated: (
    currentKeyId: string,
    limit: number,
    after?: SecretCursor,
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

/** Code-point comparison matching Rust/UTF-8 and SQLite `BINARY` `ORDER BY scope, name`. */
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

interface StoredRow {
  readonly scopeKey: string;
  readonly name: string;
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
  readonly hint: string;
  readonly updatedAt: string;
  readonly keyId: string | null;
}

const cloneUnrotated = (row: StoredRow): UnrotatedSecretRow => ({
  scopeKey: row.scopeKey,
  name: row.name,
  nonce: new Uint8Array(row.nonce),
  ciphertext: new Uint8Array(row.ciphertext),
  hint: row.hint,
  updatedAt: row.updatedAt,
  keyId: row.keyId,
});

const toSecretRow = (scope: Scope, row: StoredRow): SecretRow => ({
  scope,
  name: row.name,
  nonce: new Uint8Array(row.nonce),
  ciphertext: new Uint8Array(row.ciphertext),
  hint: row.hint,
  updatedAt: row.updatedAt,
  keyId: row.keyId,
});

const mapKey = (scopeKey: string, name: string): string => `${scopeKey}\0${name}`;

/**
 * The most UTF-8 (or BLOB) bytes each column of a secret row holds, and the row as a whole, as the
 * workspace database caps them (`packages/workspace/src/internal.ts`, `TABLES.secrets`).
 */
export const SECRET_ROW_CAPS = {
  scope: 64,
  name: 1024,
  nonce: 64,
  hint: 1024,
  keyId: 128,
  /** The whole row: each column's bytes and the record's overhead, `9 + 17` a column. */
  row: 2_000_000,
} as const;

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/** The row's scope key, if `Scope.fromKey` reads it back, as the database's `keyOf` asks. */
const keyOf = (scope: Scope): Effect.Effect<string, SecretRowsError> => {
  const key = Scope.key(scope);
  return Scope.fromKey(key).pipe(
    Effect.as(key),
    Effect.mapError(() => new SecretRowsError({ message: `bad scope ${JSON.stringify(key)}` })),
  );
};

/** Fails unless every column and the row are within `SECRET_ROW_CAPS`. */
const fits = (scopeKey: string, row: SecretRowWrite): Effect.Effect<void, SecretRowsError> => {
  const columns = [
    utf8Bytes(scopeKey),
    utf8Bytes(row.name),
    row.nonce.length,
    row.ciphertext.length,
    utf8Bytes(row.hint),
    utf8Bytes(row.keyId),
  ];
  const [scope, name, nonce, , hint, keyId] = columns as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const total = 9 + 17 * 7 + columns.reduce((a, b) => a + b, 0);
  const over =
    scope > SECRET_ROW_CAPS.scope ||
    name > SECRET_ROW_CAPS.name ||
    nonce > SECRET_ROW_CAPS.nonce ||
    hint > SECRET_ROW_CAPS.hint ||
    keyId > SECRET_ROW_CAPS.keyId ||
    total > SECRET_ROW_CAPS.row;
  return over ? Effect.fail(new SecretRowsError({ message: "secret too large" })) : Effect.void;
};

/** Handle for an in-memory `SecretRows` instance, exposing direct row inspection/seeding for tests. */
export interface InMemorySecretRows {
  readonly service: SecretRowsShape;
  readonly layer: Layer.Layer<SecretRows>;
  /** Seeds a row by parsed `Scope` (e.g. legacy rows with `keyId: null`). */
  readonly seed: (row: SecretRow) => void;
  /** Seeds a raw row by `scopeKey` string (e.g. an invalid or `> 2^53 - 1` scope for testing). */
  readonly seedRaw: (row: UnrotatedSecretRow) => void;
  readonly inspect: (scope: Scope, name: string) => SecretRow | undefined;
  readonly inspectRaw: (scopeKey: string, name: string) => UnrotatedSecretRow | undefined;
  readonly all: () => ReadonlyArray<UnrotatedSecretRow>;
  readonly clear: () => void;
}

/** Creates an in-memory `SecretRows` implementation backed by a `Map`. */
export const makeInMemorySecretRows = (options?: {
  readonly onReplaceCiphertext?: (
    params: ReplaceCiphertextParams,
    defaultImpl: () => Effect.Effect<boolean, SecretRowsError>,
  ) => Effect.Effect<boolean, SecretRowsError> | undefined;
}): InMemorySecretRows => {
  const store = new Map<string, StoredRow>();

  const defaultReplace = (
    params: ReplaceCiphertextParams,
  ): Effect.Effect<boolean, SecretRowsError> =>
    Effect.sync(() => {
      const key = mapKey(Scope.key(params.scope), params.name);
      const existing = store.get(key);
      if (existing === undefined) return false;
      if (
        !constantTimeEqual(existing.nonce, params.expectedNonce) ||
        !constantTimeEqual(existing.ciphertext, params.expectedCiphertext)
      ) {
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

  const write = (row: SecretRowWrite, now: number): void => {
    const scopeKey = Scope.key(row.scope);
    store.set(mapKey(scopeKey, row.name), {
      scopeKey,
      name: row.name,
      nonce: new Uint8Array(row.nonce),
      ciphertext: new Uint8Array(row.ciphertext),
      hint: row.hint,
      updatedAt: new Date(now).toISOString(),
      keyId: row.keyId,
    });
  };

  const service: SecretRowsShape = {
    get: (scope, name) =>
      Effect.sync(() => {
        const found = store.get(mapKey(Scope.key(scope), name));
        return found === undefined ? Option.none() : Option.some(toSecretRow(scope, found));
      }),

    put: (row) => Effect.map(Clock.currentTimeMillis, (now) => write(row, now)),

    putIfAbsent: (row) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        if (store.has(mapKey(Scope.key(row.scope), row.name))) return false;
        write(row, now);
        return true;
      }),

    delete: (scope, name) =>
      Effect.sync(() => {
        store.delete(mapKey(Scope.key(scope), name));
      }),

    deleteIf: (scope, name, expectedNonce) =>
      Effect.map(keyOf(scope), (scopeKey) => {
        const key = mapKey(scopeKey, name);
        const existing = store.get(key);
        if (existing === undefined || !constantTimeEqual(existing.nonce, expectedNonce)) {
          return false;
        }
        store.delete(key);
        return true;
      }),

    putReplacing: (row, replaced) =>
      Effect.gen(function* () {
        const scopeKey = yield* keyOf(row.scope);
        yield* fits(scopeKey, row);
        const now = yield* Clock.currentTimeMillis;
        const key = mapKey(scopeKey, replaced.name);
        const existing = store.get(key);
        if (existing === undefined || !constantTimeEqual(existing.nonce, replaced.expectedNonce)) {
          return false;
        }
        store.delete(key);
        write(row, now);
        return true;
      }),

    replaceCiphertext: (params) => {
      const override = options?.onReplaceCiphertext?.(params, () => defaultReplace(params));
      return override !== undefined ? override : defaultReplace(params);
    },

    listUnrotated: (currentKeyId, limit, after) =>
      Effect.sync(() => {
        const unrotated: Array<StoredRow> = [];
        for (const row of store.values()) {
          if (row.keyId === null || !constantTimeEqualStrings(row.keyId, currentKeyId)) {
            unrotated.push(row);
          }
        }
        unrotated.sort((a, b) => compareRowKey(a.scopeKey, a.name, b.scopeKey, b.name));
        const filtered =
          after !== undefined
            ? unrotated.filter(
                (r) => compareRowKey(r.scopeKey, r.name, after.scopeKey, after.name) > 0,
              )
            : unrotated;
        const cap = Math.max(0, limit);
        const pageRows = filtered.slice(0, cap).map(cloneUnrotated);
        return {
          rows: pageRows,
          remaining: Math.max(0, filtered.length - pageRows.length),
        };
      }),
  };

  return {
    service,
    layer: Layer.succeed(SecretRows, service),
    seed: (row) => {
      const scopeKey = Scope.key(row.scope);
      store.set(mapKey(scopeKey, row.name), {
        scopeKey,
        name: row.name,
        nonce: new Uint8Array(row.nonce),
        ciphertext: new Uint8Array(row.ciphertext),
        hint: row.hint,
        updatedAt: row.updatedAt,
        keyId: row.keyId,
      });
    },
    seedRaw: (row) => {
      store.set(mapKey(row.scopeKey, row.name), cloneUnrotated(row));
    },
    inspect: (scope, name) => {
      const found = store.get(mapKey(Scope.key(scope), name));
      return found === undefined ? undefined : toSecretRow(scope, found);
    },
    inspectRaw: (scopeKey, name) => {
      const found = store.get(mapKey(scopeKey, name));
      return found === undefined ? undefined : cloneUnrotated(found);
    },
    all: () => Array.from(store.values(), cloneUnrotated),
    clear: () => {
      store.clear();
    },
  };
};
