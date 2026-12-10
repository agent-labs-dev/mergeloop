// The encrypted secrets, as rows: ported from the secret methods of `Store` in
// `crates/store/src/lib.rs`. Nothing here encrypts or decrypts.
import { StoreError, wrap } from "@mergeloop/store/errors";
import { iso, naturals } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { bytesOf, rowFits } from "./internal.ts";

/** Who a secret belongs to: this MergeLoop (the GitHub App), or one workspace. */
export type Scope =
  | { readonly _tag: "Instance" }
  | { readonly _tag: "Installation"; readonly installationId: number };

export const scopeKey = (scope: Scope): string =>
  scope._tag === "Instance" ? "instance" : `installation:${scope.installationId}`;

export const scopeFromKey = (key: string): Option.Option<Scope> => {
  if (key === "instance") return Option.some({ _tag: "Instance" });
  const m = /^installation:(\d+)$/.exec(key);
  return m?.[1] === undefined
    ? Option.none()
    : Option.some({ _tag: "Installation", installationId: Number(m[1]) });
};

/** An encrypted secret, as stored. */
export interface SecretRow {
  readonly nonce: Uint8Array;
  readonly ciphertext: Uint8Array;
  /** The last characters, so a user can tell which key is set. */
  readonly hint: string;
  /** The master key that encrypted it. `None` for a row imported from Postgres. */
  readonly keyId: Option.Option<string>;
  /** RFC 3339, set by the store on write. */
  readonly updatedAt: string;
}

/** A secret's place, for a rotation sweep. */
export interface SecretName {
  readonly scope: Scope;
  readonly name: string;
}

type Row = {
  nonce: unknown;
  ciphertext: unknown;
  hint: string;
  key_id: string | null;
  updated_at: number;
};

export class Secrets extends Context.Service<
  Secrets,
  {
    /** Writes the row, whatever was there. */
    readonly put: (
      scope: Scope,
      name: string,
      secret: Omit<SecretRow, "updatedAt">,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    readonly get: (
      scope: Scope,
      name: string,
    ) => Effect.Effect<Option.Option<SecretRow>, StoreError>;
    readonly delete: (scope: Scope, name: string) => Effect.Effect<void, StoreError>;
    /** Every secret, by scope key and name. */
    readonly names: Effect.Effect<ReadonlyArray<SecretName>, StoreError>;
    /**
     * Up to `limit` secrets not encrypted by `keyId`, those without a key id too, by scope key
     * and name, after `after`: a rotation sweep's next page.
     */
    readonly notEncryptedBy: (
      keyId: string,
      after: Option.Option<SecretName>,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<SecretName>, StoreError>;
    /**
     * Re-encrypted: keeps the hint and `updatedAt`. Does nothing if the ciphertext is no longer
     * `was`. Whether it replaced it.
     */
    readonly replaceCiphertext: (
      scope: Scope,
      name: string,
      was: Uint8Array,
      next: { readonly nonce: Uint8Array; readonly ciphertext: Uint8Array; readonly keyId: string },
    ) => Effect.Effect<boolean, StoreError>;
  }
>()("@mergeloop/workspace/Secrets") {
  static readonly layer = Layer.effect(
    Secrets,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const names = (rows: ReadonlyArray<{ scope: string; name: string }>) =>
        Effect.forEach(rows, (r) =>
          Option.match(scopeFromKey(r.scope), {
            onNone: () =>
              Effect.fail(new StoreError({ message: `unknown secret scope ${r.scope}` })),
            onSome: (scope) => Effect.succeed({ scope, name: r.name }),
          }),
        );
      return Secrets.of({
        put: (scope, name, s, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            yield* rowFits(
              "secrets",
              7,
              [scopeKey(scope), name, s.hint, Option.getOrNull(s.keyId)],
              s.nonce.length + s.ciphertext.length,
            );
            yield* sql`INSERT INTO secrets (scope, name, nonce, ciphertext, hint, key_id, updated_at)
              VALUES (${scopeKey(scope)}, ${name}, ${s.nonce}, ${s.ciphertext}, ${s.hint},
                ${Option.getOrNull(s.keyId)}, ${now})
              ON CONFLICT (scope, name) DO UPDATE SET nonce = excluded.nonce,
                ciphertext = excluded.ciphertext, hint = excluded.hint, key_id = excluded.key_id,
                updated_at = excluded.updated_at`;
          }).pipe(wrap("save secret")),
        get: (scope, name) =>
          sql<Row>`SELECT nonce, ciphertext, hint, key_id, updated_at FROM secrets
            WHERE scope = ${scopeKey(scope)} AND name = ${name}`.pipe(
            Effect.map((rows) =>
              Option.map(Option.fromNullishOr(rows[0]), (r) => ({
                nonce: bytesOf(r.nonce),
                ciphertext: bytesOf(r.ciphertext),
                hint: r.hint,
                keyId: Option.fromNullishOr(r.key_id),
                updatedAt: iso(r.updated_at),
              })),
            ),
            wrap("read secret"),
          ),
        delete: (scope, name) =>
          sql`DELETE FROM secrets WHERE scope = ${scopeKey(scope)} AND name = ${name}`.pipe(
            Effect.asVoid,
            wrap("delete secret"),
          ),
        names: sql<{ scope: string; name: string }>`SELECT scope, name FROM secrets
          ORDER BY scope, name`.pipe(Effect.flatMap(names), wrap("read secret names")),
        notEncryptedBy: (keyId, after, limit) =>
          Effect.gen(function* () {
            yield* naturals({ limit });
            const [scope, name] = Option.match(after, {
              onNone: () => ["", ""] as const,
              onSome: (a) => [scopeKey(a.scope), a.name] as const,
            });
            const rows = yield* sql<{ scope: string; name: string }>`SELECT scope, name
              FROM secrets WHERE key_id IS NOT ${keyId} AND (scope, name) > (${scope}, ${name})
              ORDER BY scope, name LIMIT ${limit}`;
            return yield* names(rows);
          }).pipe(wrap("read secrets to rotate")),
        replaceCiphertext: (scope, name, was, next) =>
          sql<{ name: string }>`UPDATE secrets SET nonce = ${next.nonce},
              ciphertext = ${next.ciphertext}, key_id = ${next.keyId}
            WHERE scope = ${scopeKey(scope)} AND name = ${name} AND ciphertext = ${was}
            RETURNING name`.pipe(
            Effect.map((rows) => rows.length === 1),
            wrap("replace ciphertext"),
          ),
      });
    }),
  );
}
