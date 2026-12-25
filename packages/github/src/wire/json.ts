// serde_json's `Value` reads, as the Rust client reads GitHub's answers: indexing what is not
// there gives `null`, never a throw, and `as_u64`, `as_str` give nothing for another type.

/** Parsed JSON. `undefined` never appears: a missing key reads as `null`. */
export type Json =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<Json>
  | { readonly [k: string]: Json };

const isObject = (v: unknown): v is { readonly [k: string]: Json } =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `v[k1][k2]...`: a string key reads an object, a number an array; anything else is `null`. */
export const at = (v: unknown, ...path: ReadonlyArray<string | number>): Json => {
  let cur: unknown = v;
  for (const k of path) {
    if (typeof k === "number") cur = Array.isArray(cur) ? cur[k] : undefined;
    else cur = isObject(cur) && Object.hasOwn(cur, k) ? cur[k] : undefined;
    if (cur === undefined) return null;
  }
  return (cur ?? null) as Json;
};

export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);

/**
 * `as_u64`: a non-negative integer. JavaScript holds integers exactly only up to 2^53, which
 * GitHub's ids are far below; a larger one, or a fraction, reads as none.
 */
export const u64 = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

export const arr = (v: unknown): ReadonlyArray<Json> | undefined =>
  Array.isArray(v) ? (v as ReadonlyArray<Json>) : undefined;

export const obj = (v: unknown): { readonly [k: string]: Json } | undefined =>
  isObject(v) ? v : undefined;

export const isNull = (v: unknown): boolean => v === null || v === undefined;

/** `Value == Value`: deep, with a missing value as `null`. */
export const eq = (a: unknown, b: unknown): boolean => {
  const x = a ?? null;
  const y = b ?? null;
  if (x === y) return true;
  if (Array.isArray(x)) {
    return Array.isArray(y) && x.length === y.length && x.every((v, i) => eq(v, y[i]));
  }
  if (isObject(x) && isObject(y)) {
    const kx = Object.keys(x);
    return (
      kx.length === Object.keys(y).length && kx.every((k) => Object.hasOwn(y, k) && eq(x[k], y[k]))
    );
  }
  return false;
};

/** serde_json's `Display` of a value: compact JSON. */
export const show = (v: unknown): string => JSON.stringify(v ?? null);

/**
 * JSON text parsed, refusing an integer past 2^53 - 1: JavaScript would hold another number than
 * GitHub sent, so the read fails, naming the field, rather than every caller doing something of
 * its own with a wrong id. GitHub's ids are far below it today.
 */
export const parseJson = (text: string): Json =>
  JSON.parse(text, (key, value) => {
    if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new WireError(`the integer at \`${key}\` is past 2^53 - 1`);
    }
    // `1e309` parses as Infinity: no number GitHub means.
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new WireError(`the number at \`${key}\` is past what a double holds`);
    }
    return value;
  }) as Json;

/**
 * A response body as the Rust's `request` reads it: empty is `null`, JSON is parsed, anything
 * else is kept as a string. Throws `WireError` for an integer `parseJson` refuses.
 */
export const parseBody = (text: string): Json => {
  if (text === "") return null;
  try {
    return parseJson(text);
  } catch (e) {
    if (e instanceof WireError) throw e;
    return text;
  }
};

/** A field serde requires: a type error names it, as serde's does. */
export class WireError extends Error {}

export const need = <A>(value: A | undefined, what: string): A => {
  if (value === undefined) throw new WireError(what);
  return value;
};
