// `@mergeloop/vault`'s `SecretRows` port over the workspace database: the encrypted secret rows,
// as single statements. Nothing here encrypts or decrypts.
import { iso, naturals } from "@mergeloop/store/internal";
import {
  Scope,
  type SecretRow,
  SecretRows,
  SecretRowsError,
  type UnrotatedSecretRow,
} from "@mergeloop/vault";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "./Batch.ts";
import { bytesOf, recordFits } from "./internal.ts";

type Row = {
  scope: string;
  name: string;
  nonce: unknown;
  ciphertext: unknown;
  hint: string;
  key_id: string | null;
  updated_at: number;
};

const fail = (message: string) => (cause: unknown) => new SecretRowsError({ message, cause });

/**
 * The scope's stored key, refused unless `Scope.fromKey` reads it back: an installation id that
 * is negative, fractional or past 2^53 - 1 would write a row every later listing has to skip.
 */
const keyOf = (scope: Scope): Effect.Effect<string, SecretRowsError> => {
  const key = Scope.key(scope);
  return Scope.fromKey(key).pipe(
    Effect.as(key),
    Effect.mapError(fail(`bad scope ${JSON.stringify(key)}`)),
  );
};

const unrotated = (r: Row): UnrotatedSecretRow => ({
  scopeKey: r.scope,
  name: r.name,
  nonce: bytesOf(r.nonce),
  ciphertext: bytesOf(r.ciphertext),
  hint: r.hint,
  updatedAt: iso(r.updated_at),
  keyId: r.key_id,
});

const COLUMNS = "scope, name, nonce, ciphertext, hint, key_id, updated_at";

/** `SecretRows` on the workspace database. Give it a primary-only client: see `index.ts`. */
export const layer = Layer.effect(
  SecretRows,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const batch = yield* Batch;
    return SecretRows.of({
      get: (scope, name) =>
        Effect.gen(function* () {
          const key = yield* keyOf(scope);
          const rows = yield* sql<Row>`SELECT ${sql.literal(COLUMNS)} FROM secrets
            WHERE scope = ${key} AND name = ${name}`.pipe(Effect.mapError(fail("read secret")));
          return Option.map(
            Option.fromNullishOr(rows[0]),
            (r): SecretRow => ({ ...unrotated(r), scope }),
          );
        }),
      // Nonce, ciphertext and key id always together, in one statement.
      put: (row) =>
        Effect.gen(function* () {
          const key = yield* keyOf(row.scope);
          const now = yield* Clock.currentTimeMillis;
          yield* recordFits("secrets", {
            scope: key,
            name: row.name,
            nonce: row.nonce,
            ciphertext: row.ciphertext,
            hint: row.hint,
            key_id: row.keyId,
          }).pipe(Effect.mapError(fail("secret too large")));
          yield* sql`INSERT INTO secrets (scope, name, nonce, ciphertext, hint, key_id, updated_at)
            VALUES (${key}, ${row.name}, ${row.nonce}, ${row.ciphertext}, ${row.hint},
              ${row.keyId}, ${now})
            ON CONFLICT (scope, name) DO UPDATE SET nonce = excluded.nonce,
              ciphertext = excluded.ciphertext, hint = excluded.hint, key_id = excluded.key_id,
              updated_at = excluded.updated_at`.pipe(Effect.mapError(fail("save secret")));
        }),
      // One statement: the row goes in only if none of its name is there, so of two racers one
      // writes and the other sees nothing returned.
      putIfAbsent: (row) =>
        Effect.gen(function* () {
          const key = yield* keyOf(row.scope);
          const now = yield* Clock.currentTimeMillis;
          yield* recordFits("secrets", {
            scope: key,
            name: row.name,
            nonce: row.nonce,
            ciphertext: row.ciphertext,
            hint: row.hint,
            key_id: row.keyId,
          }).pipe(Effect.mapError(fail("secret too large")));
          const rows = yield* sql<{ name: string }>`INSERT INTO secrets
              (scope, name, nonce, ciphertext, hint, key_id, updated_at)
            VALUES (${key}, ${row.name}, ${row.nonce}, ${row.ciphertext}, ${row.hint},
              ${row.keyId}, ${now})
            ON CONFLICT (scope, name) DO NOTHING
            RETURNING name`.pipe(Effect.mapError(fail("save secret if absent")));
          return rows.length === 1;
        }),
      delete: (scope, name) =>
        Effect.gen(function* () {
          const key = yield* keyOf(scope);
          yield* sql`DELETE FROM secrets WHERE scope = ${key} AND name = ${name}`.pipe(
            Effect.mapError(fail("delete secret")),
          );
        }),
      // One statement, on the nonce read: of two racers, or a write since, one deletes.
      deleteIf: (scope, name, expectedNonce) =>
        Effect.gen(function* () {
          const key = yield* keyOf(scope);
          const rows = yield* sql<{ name: string }>`DELETE FROM secrets
            WHERE scope = ${key} AND name = ${name} AND nonce = ${expectedNonce}
            RETURNING name`.pipe(Effect.mapError(fail("delete secret if unchanged")));
          return rows.length === 1;
        }),
      // One statement: the row read becomes the row written, so of two racers, or a write since,
      // one changes it. With the two names one, a compare-and-swap of that row; with them two,
      // `OR REPLACE` removes a row of the written name first, so it is written over.
      putReplacing: (row, replaced) =>
        Effect.gen(function* () {
          const key = yield* keyOf(row.scope);
          const now = yield* Clock.currentTimeMillis;
          yield* recordFits("secrets", {
            scope: key,
            name: row.name,
            nonce: row.nonce,
            ciphertext: row.ciphertext,
            hint: row.hint,
            key_id: row.keyId,
          }).pipe(Effect.mapError(fail("secret too large")));
          const rows = yield* sql<{ name: string }>`UPDATE OR REPLACE secrets
            SET name = ${row.name}, nonce = ${row.nonce}, ciphertext = ${row.ciphertext},
              hint = ${row.hint}, key_id = ${row.keyId}, updated_at = ${now}
            WHERE scope = ${key} AND name = ${replaced.name} AND nonce = ${replaced.expectedNonce}
            RETURNING name`.pipe(Effect.mapError(fail("save secret in place of another")));
          return rows.length === 1;
        }),
      // A compare-and-swap on the nonce, which every seal draws afresh. The row keeps its hint
      // and `updated_at`; its size is checked with its hint at the hint's cap. A row too large
      // fails: `false` is only "another write changed it".
      replaceCiphertext: (p) =>
        Effect.gen(function* () {
          const key = yield* keyOf(p.scope);
          yield* recordFits("secrets", {
            scope: key,
            name: p.name,
            nonce: p.nonce,
            ciphertext: p.ciphertext,
            key_id: p.keyId,
          }).pipe(Effect.mapError(fail("secret too large")));
          const rows = yield* sql<{ name: string }>`UPDATE secrets SET nonce = ${p.nonce},
              ciphertext = ${p.ciphertext}, key_id = ${p.keyId}
            WHERE scope = ${key} AND name = ${p.name} AND nonce = ${p.expectedNonce}
            RETURNING name`.pipe(Effect.mapError(fail("replace ciphertext")));
          return rows.length === 1;
        }),
      listUnrotated: (currentKeyId, limit, after) =>
        Effect.gen(function* () {
          yield* naturals({ limit }).pipe(Effect.mapError(fail("bad limit")));
          const unrotatedRow = sql`(key_id IS NULL OR key_id <> ${currentKeyId})`;
          const past =
            after === undefined
              ? sql`1 = 1`
              : sql`(scope, name) > (${after.scopeKey}, ${after.name})`;
          const [rows, count] = yield* batch
            .run([
              sql<Row>`SELECT ${sql.literal(COLUMNS)} FROM secrets
                WHERE ${unrotatedRow} AND ${past} ORDER BY scope, name LIMIT ${limit}`,
              sql<{
                n: number;
              }>`SELECT count(*) AS n FROM secrets WHERE ${unrotatedRow} AND ${past}`,
            ])
            .pipe(Effect.mapError(fail("list unrotated secrets")));
          return {
            rows: rows.map(unrotated),
            remaining: Math.max(0, (count[0]?.n ?? 0) - rows.length),
          };
        }),
    });
  }),
);
