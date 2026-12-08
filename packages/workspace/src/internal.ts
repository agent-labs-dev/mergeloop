// What the workspace services share: D1's limits, and the conversions SQLite needs where
// Postgres did the work. Internal.

import { StoreError } from "@mergeloop/store/errors";
import { utf8Bytes } from "@mergeloop/store/internal";
import * as Effect from "effect/Effect";

/**
 * D1's "Maximum string, BLOB or table row size": 2,000,000 bytes
 * (developers.cloudflare.com/d1/platform/limits, read 2026-12-08). `@mergeloop/workspace/probe`
 * measures it.
 */
export const MAX_VALUE_BYTES = 2_000_000;

/** What a record holds besides its text: as `@mergeloop/store`'s `rowOverhead`. */
const overhead = (columns: number): number => 9 + 17 * columns;

/**
 * Refuses a row of `columns` columns whose text would take its record past `MAX_VALUE_BYTES`,
 * before it is written: the check of every write whose text can be large.
 */
export const rowFits = (
  table: string,
  columns: number,
  texts: ReadonlyArray<string | null | undefined>,
  blobBytes = 0,
): Effect.Effect<void, StoreError> => {
  let bytes = overhead(columns) + blobBytes;
  for (const t of texts) if (typeof t === "string") bytes += utf8Bytes(t);
  return bytes > MAX_VALUE_BYTES
    ? Effect.fail(
        new StoreError({
          message: `a ${table} row of ${bytes} bytes passes the ${MAX_VALUE_BYTES}-byte limit`,
          table,
          bytes,
        }),
      )
    : Effect.void;
};

/**
 * A BLOB column as bytes: `node:sqlite` reads a `Uint8Array`, D1 an array of numbers
 * (developers.cloudflare.com/d1/worker-api/return-object, type conversion).
 */
export const bytesOf = (value: unknown): Uint8Array => {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value as ReadonlyArray<number>);
  throw new Error(`not a BLOB: ${typeof value}`);
};

/** Splits `items` into runs whose JSON stays under `maxBytes`; one larger item runs alone. */
export const chunksOf = <A>(
  items: ReadonlyArray<A>,
  bytesOfItem: (item: A) => number,
  maxBytes: number,
): Array<Array<A>> => {
  const out: Array<Array<A>> = [];
  let run: Array<A> = [];
  let bytes = 2;
  for (const item of items) {
    const b = bytesOfItem(item) + 1;
    if (run.length > 0 && bytes + b > maxBytes) {
      out.push(run);
      run = [];
      bytes = 2;
    }
    run.push(item);
    bytes += b;
  }
  if (run.length > 0) out.push(run);
  return out;
};

/**
 * How many bytes of JSON one statement binds as a list or a run of rows: half the value limit, so
 * a value with its brackets and separators never reaches it.
 */
export const LIST_BYTES = MAX_VALUE_BYTES / 2;

/** `items` as the one JSON parameter a statement expands with `json_each`, refused past `LIST_BYTES`. */
export const boundedList = (
  what: string,
  items: ReadonlyArray<unknown>,
): Effect.Effect<string, StoreError> => {
  const json = JSON.stringify(items);
  const bytes = utf8Bytes(json);
  return bytes > LIST_BYTES
    ? Effect.fail(
        new StoreError({
          message: `a list of ${what} of ${bytes} bytes passes the ${LIST_BYTES}-byte bound`,
          bytes,
        }),
      )
    : Effect.succeed(json);
};

/** What a cut text ends with. */
export const CUT_MARKER = "…[cut]";

/** `s` cut to at most `max` UTF-8 bytes, ending with `CUT_MARKER` when cut, never mid-character. */
export const cutText = (s: string, max: number): string => {
  if (utf8Bytes(s) <= max) return s;
  const room = max - utf8Bytes(CUT_MARKER);
  let bytes = 0;
  let end = 0;
  for (const ch of s) {
    const b = utf8Bytes(ch);
    if (bytes + b > room) break;
    bytes += b;
    end += ch.length;
  }
  return `${s.slice(0, end)}${CUT_MARKER}`;
};
