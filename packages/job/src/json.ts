// JSON as serde_json reads it, in one pass over the text: for anything a job hands back, and the
// review in an agent's reply. What serde_json would not read is refused: a lone surrogate, a
// control character in a string, a malformed number, or anything after the value; and nesting
// past a bound, as a recursive reader must have one. Every limit is enforced as its token is
// scanned, before anything is built for it, and the value is built as it is read: what is held
// is the value, never a tree of the text beside it. A shape says, per object, which keys are a
// struct's fields, so a field given twice is refused where the Rust's reader refuses it, and
// where the Rust buffers a value whole, so a number there must be within a double's range.
import * as Result from "effect/Result";

export interface Limits {
  /** Objects and arrays nested: serde_json refuses past 127 where it reads a value. */
  readonly depth: number;
  /** Bytes of UTF-8 in any key or string: past it, refused as it is read. */
  readonly stringMax?: number;
  /** Whether a NUL in a key or string is refused. */
  readonly noNul?: boolean;
  /**
   * Whether every number must be within a double's range, as when the Rust reads the whole text
   * into a `serde_json::Value`; else only where the shape says the Rust buffers it.
   */
  readonly finite?: boolean;
  /**
   * What is kept of each string value (not of keys): the first `bytes` of it at most, then
   * `keep` of that. The rest is read, never held.
   */
  readonly kept?: { readonly bytes: number; readonly keep: (s: string) => string };
}

const U64_MAX = 2n ** 64n - 1n;
/** serde_json's `POW10`: each a literal, so each correctly rounded. */
const POW10 = Array.from({ length: 309 }, (_, k) => Number(`1e${k}`));

/**
 * Whether serde_json, built without `float_roundtrip` as this repo's is, reads the number token
 * `n` within a double's range, by its own arithmetic (`parse_integer` and what it calls): the
 * significand as a `u64` until a digit would overflow it, each digit of the integer part past
 * that a power of ten, the fraction's past that dropped, then `f64_from_parts`, which
 * multiplies by a power of ten and refuses infinity. Not the correctly
 * rounded parse: it refuses some tokens `Number` reads as finite. `n` is a valid JSON number.
 */
export const inRange = (n: string): boolean => {
  let i = n.startsWith("-") ? 1 : 0;
  const digit = (k: number) => {
    const c = n.charCodeAt(k);
    return c >= 0x30 && c <= 0x39 ? c - 0x30 : -1;
  };
  let significand = 0n;
  let exponent = 0;
  /** `significand * 10 + d`, or nothing past `u64::MAX`: serde_json's `overflow!`. */
  const times10 = (d: number) => {
    const next = significand * 10n + BigInt(d);
    return next > U64_MAX ? undefined : next;
  };
  // `parse_integer`, then `parse_long_integer` once a digit would overflow.
  let long = false;
  for (; digit(i) >= 0; i++) {
    const next = long ? undefined : times10(digit(i));
    if (next === undefined) {
      long = true;
      exponent++;
    } else significand = next;
  }
  // `parse_decimal`, then `parse_decimal_overflow`, which drops the rest.
  if (n[i] === ".") {
    i++;
    let dropping = false;
    for (; digit(i) >= 0; i++) {
      const next = dropping ? undefined : times10(digit(i));
      if (next === undefined) dropping = true;
      else {
        significand = next;
        exponent--;
      }
    }
  }
  // `parse_exponent`. Its refusal of an exponent past `i32::MAX`, and its saturation, decide as
  // plain arithmetic does: a non-zero significand far past either end is infinite or zero.
  if (n[i] === "e" || n[i] === "E") {
    i++;
    const up = n[i] !== "-";
    if (n[i] === "+" || n[i] === "-") i++;
    let e = 0;
    for (; digit(i) >= 0; i++) e = Math.min(e * 10 + digit(i), 1e10);
    exponent += up ? e : -e;
  }
  // `f64_from_parts`: a division is never infinite; past `POW10`, only zero is finite.
  const pow = POW10[exponent];
  return (
    exponent < 0 ||
    (pow === undefined ? significand === 0n : Number.isFinite(Number(significand) * pow))
  );
};

/** Why a text is refused: not JSON as serde_json reads it, nested too deep, past a bound, or a
 * struct's field given twice (as `path.field`). */
export type Refusal =
  | { readonly _tag: "NotJson" }
  /** JSON, but serde_json reads it not: a lone surrogate, or a number past a double. */
  | { readonly _tag: "Serde" }
  | { readonly _tag: "TooDeep" }
  | { readonly _tag: "TooLong" }
  | { readonly _tag: "Nul" }
  | { readonly _tag: "Twice"; readonly field: string };

/** What the Rust reads at a place: a struct's fields, a list, an internally tagged enum, a value
 * it buffers whole (an untagged enum), or one it reads whole or ignores. */
export type Shape =
  | { readonly _tag: "Struct"; readonly fields: Readonly<Record<string, Shape>> }
  | { readonly _tag: "List"; readonly of: Shape }
  /** Its tag, and each variant's fields: buffered whole, as serde reads an internally tagged
   * enum; a variant's own keys, past the tag, are its struct's. */
  | {
      readonly _tag: "Tagged";
      readonly tag: string;
      readonly variants: Readonly<Record<string, Readonly<Record<string, Shape>>>>;
    }
  /** Buffered whole, as serde reads an untagged enum: no field of it is a struct's. */
  | { readonly _tag: "Buffered" }
  | { readonly _tag: "Any" };

export const ANY: Shape = { _tag: "Any" };

/** A number serde reads as a float, which no field of what a job hands back takes. */
export const FLOAT = Symbol("float");

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

class Refused {
  readonly refusal: Refusal;
  constructor(refusal: Refusal) {
    this.refusal = refusal;
  }
}
const refuse = (refusal: Refusal): never => {
  throw new Refused(refusal);
};
const NOT_JSON: Refusal = { _tag: "NotJson" };
const SERDE: Refusal = { _tag: "Serde" };
const EVERY: NonNullable<Limits["kept"]> = { bytes: Number.POSITIVE_INFINITY, keep: (s) => s };

export const utf8Bytes = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
};

/**
 * The value `text` holds, as the schemas decode it, or why it is refused: an object's last key
 * wins where no shape refused two; a number with a fraction or an exponent, or `-0`, is `FLOAT`.
 */
export const read = (
  text: string,
  limits: Limits,
  shape: Shape = ANY,
): Result.Result<unknown, Refusal> => {
  let i = 0;
  /** The first field given twice: refused once the text is read, if nothing else is. */
  let twice: string | undefined;
  const stringMax = limits.stringMax ?? Number.POSITIVE_INFINITY;
  const space = () => {
    for (;;) {
      const c = text.charCodeAt(i);
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return;
      i++;
    }
  };
  const hex4 = (at: number): number => {
    const h = text.slice(at, at + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(h)) refuse(NOT_JSON);
    return Number.parseInt(h, 16);
  };
  /** A key, or a string value as far as `kept` keeps it: the rest is read, never held. */
  const string = (kept?: Limits["kept"]): string => {
    i++; // the opening quote
    const keepMax = kept?.bytes ?? Number.POSITIVE_INFINITY;
    let out = "";
    let bytes = 0;
    /** Where what is read and not yet kept starts; none once no more is kept. */
    let run: number | undefined = i;
    /** Keeps what is read and not yet kept, up to `i`. */
    const flush = () => {
      if (run !== undefined && run < i) out += text.slice(run, i);
    };
    /** Counts `w` more bytes: refused past the limit, kept no further past what is kept. */
    const count = (w: number) => {
      if (bytes + w > stringMax) refuse({ _tag: "TooLong" });
      if (run !== undefined && bytes + w > keepMax) {
        flush();
        run = undefined;
      }
      bytes += w;
    };
    for (;;) {
      if (i >= text.length) refuse(NOT_JSON);
      const c = text.charCodeAt(i);
      if (c === 0x22) break;
      if (c < 0x20) refuse(NOT_JSON);
      if (c !== 0x5c) {
        // Raw: the text is well formed, so a high surrogate here comes with its pair.
        const pair = c >= 0xd800 && c < 0xdc00;
        count(c < 0x80 ? 1 : c < 0x800 ? 2 : pair ? 4 : 3);
        i += pair ? 2 : 1;
        continue;
      }
      flush();
      let decoded: string;
      const e = text[i + 1];
      if (e === "u") {
        const u = hex4(i + 2);
        if (u >= 0xdc00 && u < 0xe000) refuse(SERDE);
        if (u >= 0xd800 && u < 0xdc00) {
          if (text[i + 6] !== "\\" || text[i + 7] !== "u") refuse(SERDE);
          const low = hex4(i + 8);
          if (low < 0xdc00 || low >= 0xe000) refuse(SERDE);
          decoded = String.fromCharCode(u, low);
          i += 12;
        } else {
          decoded = String.fromCharCode(u);
          i += 6;
        }
      } else {
        const plain = e === undefined ? undefined : ESCAPES[e];
        if (plain === undefined) return refuse(NOT_JSON);
        decoded = plain;
        i += 2;
      }
      if (limits.noNul === true && decoded === "\u0000") refuse({ _tag: "Nul" });
      // The escape's text is not the string's: what is kept goes on after it.
      if (run !== undefined) run = i;
      count(utf8Bytes(decoded));
      if (run !== undefined) out += decoded;
    }
    flush();
    i++; // the closing quote
    return kept === undefined ? out : kept.keep(out);
  };
  /** The tag's value of the object opening at `i`, read ahead without building anything. */
  const tagAhead = (tag: string): string | undefined => {
    const at = i;
    try {
      i++;
      space();
      if (text.charCodeAt(i) === 0x7d) return undefined;
      for (;;) {
        space();
        if (text[i] !== '"') return undefined;
        const key = string();
        space();
        if (text[i] !== ":") return undefined;
        i++;
        space();
        if (key === tag) return text[i] === '"' ? string() : undefined;
        skip();
        space();
        if (text[i] !== ",") return undefined;
        i++;
      }
    } catch (e) {
      if (e instanceof Refused) return undefined;
      throw e;
    } finally {
      i = at;
    }
  };
  /** Past one value, holding nothing: its brackets counted, its strings read past. */
  const skip = () => {
    let depth = 0;
    for (;;) {
      if (i >= text.length) refuse(NOT_JSON);
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        i++;
        while (i < text.length && text.charCodeAt(i) !== 0x22)
          i += text.charCodeAt(i) === 0x5c ? 2 : 1;
        if (i >= text.length) refuse(NOT_JSON);
        i++;
      } else if (c === 0x7b || c === 0x5b) {
        depth++;
        i++;
      } else if (c === 0x7d || c === 0x5d) {
        if (depth === 0) return;
        depth--;
        i++;
      } else if (c === 0x2c && depth === 0) return;
      else i++;
    }
  };
  const value = (depth: number, shape: Shape, finite: boolean, at: string): unknown => {
    space();
    const c = text[i];
    if (c === "{") {
      if (depth >= limits.depth) refuse({ _tag: "TooDeep" });
      // What the Rust buffers whole holds every number to a double's range.
      const whole = finite || shape._tag === "Tagged" || shape._tag === "Buffered";
      let fields: Readonly<Record<string, Shape>> = {};
      if (shape._tag === "Struct") fields = shape.fields;
      else if (shape._tag === "Tagged") {
        // The tag is a field too: given twice, it is refused.
        const tag = tagAhead(shape.tag);
        const variant =
          tag !== undefined && Object.hasOwn(shape.variants, tag) ? shape.variants[tag] : undefined;
        fields = { ...(variant ?? {}), [shape.tag]: ANY };
      }
      const seen = new Set<string>();
      const entries = new Map<string, unknown>();
      i++;
      space();
      if (text[i] === "}") i++;
      else
        for (;;) {
          space();
          if (text[i] !== '"') refuse(NOT_JSON);
          const key = string();
          space();
          if (text[i] !== ":") refuse(NOT_JSON);
          i++;
          const field = Object.hasOwn(fields, key) ? fields[key] : undefined;
          if (field !== undefined) {
            if (seen.has(key)) twice ??= `${at}.${key}`;
            seen.add(key);
          }
          // Map keeps the first place of a key given twice, and its last value, as an object does.
          entries.set(key, value(depth + 1, field ?? ANY, whole, `${at}.${key}`));
          space();
          if (text[i] === ",") {
            i++;
            continue;
          }
          if (text[i] === "}") {
            i++;
            break;
          }
          refuse(NOT_JSON);
        }
      return Object.fromEntries(entries);
    }
    if (c === "[") {
      if (depth >= limits.depth) refuse({ _tag: "TooDeep" });
      const of = shape._tag === "List" ? shape.of : ANY;
      const whole = finite || shape._tag === "Buffered";
      const items: Array<unknown> = [];
      i++;
      space();
      if (text[i] === "]") i++;
      else
        for (;;) {
          items.push(value(depth + 1, of, whole, `${at}[${items.length}]`));
          space();
          if (text[i] === ",") {
            i++;
            continue;
          }
          if (text[i] === "]") {
            i++;
            break;
          }
          refuse(NOT_JSON);
        }
      return items;
    }
    if (c === '"') return string(limits.kept ?? EVERY);
    if (text.startsWith("true", i)) {
      i += 4;
      return true;
    }
    if (text.startsWith("false", i)) {
      i += 5;
      return false;
    }
    if (text.startsWith("null", i)) {
      i += 4;
      return null;
    }
    NUMBER.lastIndex = i;
    const n = NUMBER.exec(text)?.[0];
    if (n === undefined || n === "") return refuse(NOT_JSON);
    const whole = finite || limits.finite === true || shape._tag === "Buffered";
    if (whole && !inRange(n)) refuse(SERDE);
    i += n.length;
    return /[.eE]|^-0$/.test(n) ? FLOAT : Number(n);
  };
  if (!text.isWellFormed()) return Result.fail(SERDE);
  try {
    const v = value(0, shape, false, "");
    space();
    if (i !== text.length) refuse(NOT_JSON);
    if (twice !== undefined) refuse({ _tag: "Twice", field: twice });
    return Result.succeed(v);
  } catch (e) {
    if (e instanceof Refused) return Result.fail(e.refusal);
    throw e;
  }
};
