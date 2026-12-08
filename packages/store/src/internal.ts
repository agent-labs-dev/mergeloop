// Conversions between the store's SQLite columns and the domain's values. Internal.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { StoreError } from "./StoreError.ts";

/** Postgres `to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')` of a unix-ms time. */
export const iso = (ms: number): string => new Date(ms).toISOString();

export const DAY_MS = 86_400_000;

/** A column that may be SQL NULL. */
export const option = <A>(value: A | null | undefined): Option.Option<A> =>
  value === null || value === undefined ? Option.none() : Option.some(value);

/** An `Option` bound as a parameter: `None` is NULL. */
export const nullable = <A>(value: Option.Option<A>): A | null => Option.getOrNull(value);

/** A boolean bound as a parameter: SQLite has no boolean, and the tables check for 0 or 1. */
export const bit = (b: boolean): 0 | 1 => (b ? 1 : 0);

/** JSON text, as the JSONB column held it. */
export const encodeJson = <S extends Schema.Codec<unknown, unknown>>(schema: S) => {
  const encode = Schema.encodeSync(schema);
  return (value: S["Type"]): string => JSON.stringify(encode(value));
};

/** A JSON column, decoded with the domain's schema. */
export const decodeJson = <S extends Schema.Codec<unknown, unknown>>(schema: S, what: string) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (text: string): Effect.Effect<S["Type"], StoreError> =>
    Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: (cause) => new StoreError({ message: `${what} is not JSON`, cause }),
    }).pipe(
      Effect.flatMap((json) => decode(json)),
      Effect.mapError((cause) =>
        cause instanceof StoreError ? cause : new StoreError({ message: `bad ${what}`, cause }),
      ),
    ) as Effect.Effect<S["Type"], StoreError>;
};

/** A JSON column of any shape, as `serde_json::Value`. */
export const parseJson = (text: string, what: string): Effect.Effect<unknown, StoreError> =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause) => new StoreError({ message: `${what} is not JSON`, cause }),
  });
