// A delivery's JSON, read straight from its bytes, keeping only the fields a shape names.
//
// The Rust parses the whole body into a `serde_json::Value`. A delivery is up to 25 MB, and a
// Worker has 128 MB: the body as bytes, then as a string, then as a tree of objects would not
// fit. So the body is read once, from its bytes, and every value off the shape is checked and
// skipped without being made. What is kept is the few fields the event table reads.
//
// It accepts what `serde_json::from_slice::<Value>` accepts, and refuses what it refuses: RFC
// 8259's grammar, no trailing commas, strings of valid UTF-8 without a lone surrogate escape, at
// most 127 arrays and objects deep (serde_json's recursion limit), any value at the top, nothing
// but whitespace after it. A key given twice keeps its last value, as `Value`'s map does.
//
// Read as `Value`'s accessors read: a field that is missing, or of another type, is not there.
// A number is kept only as `as_u64` reads it, a non-negative integer, and only up to 2^53 - 1,
// as JavaScript holds no larger integer exactly: past it reads as not there, where the Rust
// would read it. GitHub's ids are far below it.

/** What to keep of a value. */
export type Shape =
  /** A string or a number, as it is; anything else reads as `OTHER`. */
  | { readonly kind: "scalar" }
  | { readonly kind: "object"; readonly fields: { readonly [key: string]: Shape } }
  | { readonly kind: "array"; readonly items: Shape }
  /** An array of strings: only which of `strings` it holds. */
  | { readonly kind: "among"; readonly strings: ReadonlyArray<string> };

export const scalar: Shape = { kind: "scalar" };
export const object = (fields: { readonly [key: string]: Shape }): Shape => ({
  kind: "object",
  fields,
});
export const array = (items: Shape): Shape => ({ kind: "array", items });
export const among = (strings: ReadonlyArray<string>): Shape => ({ kind: "among", strings });

/** A value that is there, but is none of what its shape keeps. */
export const OTHER: unique symbol = Symbol("other");

export type Picked =
  | null
  | string
  | number
  | typeof OTHER
  | PickedObject
  | ReadonlyArray<Picked>
  | ReadonlySet<string>;

export interface PickedObject {
  readonly [key: string]: Picked;
}

/** serde_json's recursion limit: the 128th array or object inside another fails. */
export const MAX_DEPTH = 127;

const FAIL: unique symbol = Symbol("fail");
type Fail = typeof FAIL;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;

const utf8 = new TextDecoder("utf-8");

/** The parse, over one body. Every method returns `FAIL` on the first byte it refuses. */
class Reader {
  pos = 0;
  constructor(readonly b: Uint8Array) {}

  ws(): void {
    const b = this.b;
    let i = this.pos;
    while (i < b.length) {
      const c = b[i];
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) break;
      i++;
    }
    this.pos = i;
  }

  /** A value, kept as `shape` says, or skipped when `shape` is `undefined`. */
  value(shape: Shape | undefined, depth: number): Picked | undefined | Fail {
    const c = this.b[this.pos];
    switch (c) {
      case 0x7b:
        return this.object(shape, depth + 1);
      case 0x5b:
        return this.array(shape, depth + 1);
      case QUOTE: {
        const s = this.string(shape?.kind === "scalar");
        if (s === FAIL) return FAIL;
        return shape === undefined ? undefined : shape.kind === "scalar" ? s : OTHER;
      }
      case 0x74:
        return this.literal("true", shape);
      case 0x66:
        return this.literal("false", shape);
      case 0x6e:
        return this.literal("null", shape, null);
      default:
        return c === 0x2d || (c !== undefined && c >= 0x30 && c <= 0x39)
          ? this.number(shape)
          : FAIL;
    }
  }

  literal(text: string, shape: Shape | undefined, kept: Picked = OTHER): Picked | undefined | Fail {
    for (let k = 0; k < text.length; k++) {
      if (this.b[this.pos + k] !== text.charCodeAt(k)) return FAIL;
    }
    this.pos += text.length;
    return shape === undefined ? undefined : kept;
  }

  number(shape: Shape | undefined): Picked | undefined | Fail {
    const b = this.b;
    const start = this.pos;
    let i = start;
    let integer = true;
    if (b[i] === 0x2d) {
      integer = false;
      i++;
    }
    const digits = () => {
      const from = i;
      while (i < b.length && (b[i] as number) >= 0x30 && (b[i] as number) <= 0x39) i++;
      return i - from;
    };
    if (b[i] === 0x30) i++;
    else if (digits() === 0) return FAIL;
    if (b[i] === 0x2e) {
      integer = false;
      i++;
      if (digits() === 0) return FAIL;
    }
    if (b[i] === 0x65 || b[i] === 0x45) {
      integer = false;
      i++;
      if (b[i] === 0x2b || b[i] === 0x2d) i++;
      if (digits() === 0) return FAIL;
    }
    this.pos = i;
    if (shape === undefined) return undefined;
    if (shape.kind !== "scalar" || !integer) return OTHER;
    const n = Number(utf8.decode(b.subarray(start, i)));
    return Number.isSafeInteger(n) ? n : OTHER;
  }

  /** A string at `pos`, its quotes too: its text when `keep`, else `""`. */
  string(keep: boolean): string | Fail {
    const b = this.b;
    let i = this.pos + 1;
    const start = i;
    let escaped = false;
    for (;;) {
      const c = b[i];
      if (c === undefined || c < 0x20) return FAIL;
      if (c === QUOTE) break;
      if (c === BACKSLASH) {
        escaped = true;
        const e = b[i + 1];
        if (e === 0x75) {
          const unit = this.hex4(i + 2);
          if (unit === FAIL) return FAIL;
          if (unit >= 0xdc00 && unit <= 0xdfff) return FAIL;
          if (unit >= 0xd800 && unit <= 0xdbff) {
            if (b[i + 6] !== BACKSLASH || b[i + 7] !== 0x75) return FAIL;
            const low = this.hex4(i + 8);
            if (low === FAIL || low < 0xdc00 || low > 0xdfff) return FAIL;
            i += 12;
          } else {
            i += 6;
          }
        } else if (
          e === QUOTE ||
          e === BACKSLASH ||
          e === 0x2f ||
          e === 0x62 ||
          e === 0x66 ||
          e === 0x6e ||
          e === 0x72 ||
          e === 0x74
        ) {
          i += 2;
        } else {
          return FAIL;
        }
      } else if (c < 0x80) {
        i++;
      } else {
        const n = utf8Length(b, i);
        if (n === 0) return FAIL;
        i += n;
      }
    }
    this.pos = i + 1;
    if (!keep) return "";
    const raw = b.subarray(start, i);
    return escaped ? unescapeString(utf8.decode(raw)) : utf8.decode(raw);
  }

  hex4(at: number): number | Fail {
    let v = 0;
    for (let k = 0; k < 4; k++) {
      const d = hexDigit(this.b[at + k]);
      if (d < 0) return FAIL;
      v = v * 16 + d;
    }
    return v;
  }

  object(shape: Shape | undefined, depth: number): Picked | undefined | Fail {
    if (depth > MAX_DEPTH) return FAIL;
    const fields = shape?.kind === "object" ? shape.fields : undefined;
    const out: { [key: string]: Picked } | undefined =
      fields === undefined ? undefined : Object.create(null);
    this.pos++;
    this.ws();
    if (this.b[this.pos] === 0x7d) {
      this.pos++;
      return this.kept(shape, out);
    }
    for (;;) {
      if (this.b[this.pos] !== QUOTE) return FAIL;
      const key = this.string(fields !== undefined);
      if (key === FAIL) return FAIL;
      this.ws();
      if (this.b[this.pos] !== 0x3a) return FAIL;
      this.pos++;
      this.ws();
      const field = fields !== undefined && Object.hasOwn(fields, key) ? fields[key] : undefined;
      const v = this.value(field, depth);
      if (v === FAIL) return FAIL;
      if (out !== undefined && field !== undefined && v !== undefined) out[key] = v;
      this.ws();
      const c = this.b[this.pos];
      this.pos++;
      if (c === 0x7d) return this.kept(shape, out);
      if (c !== 0x2c) return FAIL;
      this.ws();
    }
  }

  array(shape: Shape | undefined, depth: number): Picked | undefined | Fail {
    if (depth > MAX_DEPTH) return FAIL;
    const items = shape?.kind === "array" ? shape.items : undefined;
    const among = shape?.kind === "among" ? shape.strings : undefined;
    const out: Array<Picked> | undefined = items === undefined ? undefined : [];
    const found: Set<string> | undefined = among === undefined ? undefined : new Set();
    this.pos++;
    this.ws();
    if (this.b[this.pos] === 0x5d) {
      this.pos++;
      return this.keptArray(shape, out, found);
    }
    for (;;) {
      let v: Picked | undefined | Fail;
      if (among !== undefined && this.b[this.pos] === QUOTE) {
        const s = this.string(true);
        if (s === FAIL) return FAIL;
        if (among.includes(s)) found?.add(s);
        v = undefined;
      } else {
        v = this.value(items, depth);
      }
      if (v === FAIL) return FAIL;
      if (out !== undefined && v !== undefined) out.push(v);
      this.ws();
      const c = this.b[this.pos];
      this.pos++;
      if (c === 0x5d) return this.keptArray(shape, out, found);
      if (c !== 0x2c) return FAIL;
      this.ws();
    }
  }

  kept(shape: Shape | undefined, out: PickedObject | undefined): Picked | undefined {
    return shape === undefined ? undefined : (out ?? OTHER);
  }

  keptArray(
    shape: Shape | undefined,
    out: ReadonlyArray<Picked> | undefined,
    found: ReadonlySet<string> | undefined,
  ): Picked | undefined {
    return shape === undefined ? undefined : (out ?? found ?? OTHER);
  }
}

const hexDigit = (c: number | undefined): number => {
  if (c === undefined) return -1;
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
  if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10;
  return -1;
};

const inRange = (c: number | undefined, lo: number, hi: number): boolean =>
  c !== undefined && c >= lo && c <= hi;

/** The length of the well-formed UTF-8 sequence at `i` (Unicode's table 3-7), or 0. */
const utf8Length = (b: Uint8Array, i: number): number => {
  const c = b[i] as number;
  const cont = (k: number) => inRange(b[i + k], 0x80, 0xbf);
  if (c >= 0xc2 && c <= 0xdf) return cont(1) ? 2 : 0;
  if (c === 0xe0) return inRange(b[i + 1], 0xa0, 0xbf) && cont(2) ? 3 : 0;
  if ((c >= 0xe1 && c <= 0xec) || c === 0xee || c === 0xef) return cont(1) && cont(2) ? 3 : 0;
  if (c === 0xed) return inRange(b[i + 1], 0x80, 0x9f) && cont(2) ? 3 : 0;
  if (c === 0xf0) return inRange(b[i + 1], 0x90, 0xbf) && cont(2) && cont(3) ? 4 : 0;
  if (c >= 0xf1 && c <= 0xf3) return cont(1) && cont(2) && cont(3) ? 4 : 0;
  if (c === 0xf4) return inRange(b[i + 1], 0x80, 0x8f) && cont(2) && cont(3) ? 4 : 0;
  return 0;
};

const SIMPLE: { readonly [c: string]: string } = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/** The text of a string whose escapes were checked already. */
const unescapeString = (s: string): string =>
  s.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, e: string) =>
    e.length === 5 ? String.fromCharCode(Number.parseInt(e.slice(1), 16)) : (SIMPLE[e] ?? e),
  );

/**
 * What `shape` keeps of the JSON in `body`, or `undefined` when it is not JSON. A top-level value
 * other than an object reads as an empty object, as indexing a `Value` that is not one does.
 */
export const pick = (body: Uint8Array, shape: Shape): PickedObject | undefined => {
  const r = new Reader(body);
  r.ws();
  const v = r.value(shape, 0);
  if (v === FAIL) return undefined;
  r.ws();
  if (r.pos !== body.length) return undefined;
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Set)
    ? (v as PickedObject)
    : {};
};

/** `v[k1][k2]...` as `Value` indexes: a missing key, or a step into what is no object, is `null`. */
export const at = (v: Picked | undefined, ...path: ReadonlyArray<string>): Picked => {
  let cur: Picked | undefined = v;
  for (const k of path) {
    if (
      typeof cur !== "object" ||
      cur === null ||
      Array.isArray(cur) ||
      cur instanceof Set ||
      !Object.hasOwn(cur, k)
    ) {
      return null;
    }
    cur = (cur as PickedObject)[k];
  }
  return cur ?? null;
};

/** `as_str`. */
export const str = (v: Picked): string | undefined => (typeof v === "string" ? v : undefined);

/** `as_u64`, up to 2^53 - 1. */
export const u64 = (v: Picked): number | undefined => (typeof v === "number" ? v : undefined);

/** `as_array`, of kept items. */
export const items = (v: Picked): ReadonlyArray<Picked> | undefined =>
  Array.isArray(v) ? (v as ReadonlyArray<Picked>) : undefined;

/** Which of its `among` strings an array held; `undefined` when it was no array. */
export const held = (v: Picked): ReadonlySet<string> | undefined =>
  v instanceof Set ? v : undefined;
