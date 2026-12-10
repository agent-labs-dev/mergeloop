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

/**
 * Postgres's `percentile_cont(p) WITHIN GROUP (ORDER BY x)` of `sorted`, ascending: the linear
 * interpolation between the rows at `floor` and `ceil` of `p * (n - 1)`, computed as Postgres's
 * `float8_lerp` does, `lo + p' * (hi - lo)`. `null` for no rows, as Postgres.
 */
export const percentileCont = (sorted: ReadonlyArray<number>, p: number): number | null => {
  const n = sorted.length;
  if (n === 0) return null;
  const pos = p * (n - 1);
  const first = Math.floor(pos);
  const second = Math.ceil(pos);
  const lo = sorted[first] as number;
  if (first === second) return lo;
  const hi = sorted[second] as number;
  return lo + (pos - first) * (hi - lo);
};

/** Postgres's `avg` of `float8`: the sum in the order given, over the count. `null` for none. */
export const mean = (values: ReadonlyArray<number>): number | null => {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
};

/** Ascending, numerically: `Array.prototype.sort` compares as strings. */
export const ascending = (values: ReadonlyArray<number>): Array<number> =>
  [...values].sort((a, b) => a - b);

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
