// Conversions between the store's SQLite columns and the domain's values, and the checks every
// method makes of its arguments. Internal.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { StoreError } from "./StoreError.ts";

/** Postgres `to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')` of a unix-ms time. */
export const iso = (ms: number): string => new Date(ms).toISOString();

export const DAY_MS = 86_400_000;

/**
 * The largest row the store writes. A Durable Object's SQLite refuses a value or row past 8 MiB
 * ("8 MB" in developers.cloudflare.com/durable-objects/platform/limits): measured by
 * `@mergeloop/store/probe` on workerd and on Cloudflare, a two-string row of 8,388,633 bytes is
 * written and one byte more is `SQLITE_TOOBIG`. Less room for the row's other columns.
 */
export const MAX_ROW_BYTES = 8 * 1024 * 1024 - 64 * 1024;

/** A column that may be SQL NULL. */
export const option = <A>(value: A | null | undefined): Option.Option<A> =>
  value === null || value === undefined ? Option.none() : Option.some(value);

/** An `Option` bound as a parameter: `None` is NULL. */
export const nullable = <A>(value: Option.Option<A>): A | null => Option.getOrNull(value);

/** A boolean bound as a parameter: SQLite has no boolean, and the tables check for 0 or 1. */
export const bit = (b: boolean): 0 | 1 => (b ? 1 : 0);

/**
 * Refuses an argument that is not an integer, or below `min`: SQLite would take `LIMIT -1` as no
 * limit, and a fraction fails only as a STRICT column's type error.
 */
export const integers = (
  args: Readonly<Record<string, number>>,
  min = Number.MIN_SAFE_INTEGER,
): Effect.Effect<void, StoreError> => {
  for (const [name, n] of Object.entries(args)) {
    if (!Number.isSafeInteger(n) || n < min) {
      return Effect.fail(
        new StoreError({ message: `${name} must be an integer of at least ${min}, not ${n}` }),
      );
    }
  }
  return Effect.void;
};

/** `now`, durations and limits: integers of at least 0. */
export const naturals = (args: Readonly<Record<string, number>>) => integers(args, 0);

/**
 * Refuses a cache key or prefix holding a NUL: SQLite's `length()` stops at one, so the prefix
 * comparison would go wrong. Keys are made of SHAs, branch names and numbers, and never hold one.
 */
export const noNul = (what: string, s: string): Effect.Effect<void, StoreError> =>
  s.includes("\u0000")
    ? Effect.fail(new StoreError({ message: `a ${what} may not hold a NUL character` }))
    : Effect.void;

/** UTF-8 bytes of `s`, as SQLite stores it: a lone surrogate as U+FFFD, 3 bytes. */
const utf8Bytes = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const u = s.charCodeAt(i);
    if (u < 0x80) n += 1;
    else if (u < 0x800) n += 2;
    else if (u >= 0xd800 && u < 0xdc00 && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
};

/**
 * Refuses a row whose values would pass `MAX_ROW_BYTES`, before the statement runs. A string
 * counts its UTF-8 bytes; a number is the byte length of a column the row keeps, read from it.
 */
export const fits = (
  table: string,
  values: ReadonlyArray<string | number | null>,
): Effect.Effect<void, StoreError> => {
  let bytes = 0;
  for (const v of values) {
    if (typeof v === "string") bytes += utf8Bytes(v);
    else if (typeof v === "number") bytes += v;
  }
  return bytes > MAX_ROW_BYTES
    ? Effect.fail(
        new StoreError({
          message: `a ${table} row of ${bytes} bytes passes the ${MAX_ROW_BYTES}-byte limit`,
          table,
          bytes,
        }),
      )
    : Effect.void;
};

/** `JSON.stringify`, failing as a `StoreError` on what JSON cannot hold, as a `bigint`. */
export const stringify = (value: unknown, what: string): Effect.Effect<string, StoreError> =>
  Effect.try({
    try: () => JSON.stringify(value) ?? "null",
    catch: (cause) => new StoreError({ message: `${what} is not JSON`, cause }),
  });

/** JSON text, as the JSONB column held it. */
export const encodeJson = <S extends Schema.Codec<unknown, unknown>>(schema: S, what: string) => {
  const encode = Schema.encodeEffect(schema);
  return (value: S["Type"]): Effect.Effect<string, StoreError> =>
    (encode(value) as Effect.Effect<unknown, unknown>).pipe(
      Effect.mapError((cause) => new StoreError({ message: `bad ${what}`, cause })),
      Effect.flatMap((encoded) => stringify(encoded, what)),
    );
};

/** A JSON column, decoded with the domain's schema. */
export const decodeJson = <S extends Schema.Codec<unknown, unknown>>(schema: S, what: string) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (text: string): Effect.Effect<S["Type"], StoreError> =>
    parseJson(text, what).pipe(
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
