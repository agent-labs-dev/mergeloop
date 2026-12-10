// A delivery's JSON, read straight from its bytes into a fixed set of slots: only the fields a
// layout names, each kept within a cap in bytes.
//
// The Rust parses the whole body into a `serde_json::Value`. A delivery is up to 25 MB, a Worker
// has 128 MB, and `JSON.parse` of a large push costs 50 to 80 MB. So the body is read once, from
// its bytes, and what the scan holds does not grow with it:
//
// - the slots are fixed when the layout is built;
// - a kept string is noted by where it lies in the body, and decoded once, at the end, if its
//   escaped form is within its cap; over its cap it reads as `OTHER`, present but not a string,
//   as a number past 2^53 does;
// - keys and set members are compared with the names wanted as they are read, escapes decoded on
//   the fly: nothing is decoded to find out it was not wanted;
// - a list is folded into its slots item by item: constant state however long it is;
// - a number is read with integer arithmetic on two 32-bit halves: no allocation.
//
// It takes what `serde_json::from_slice::<Value>` takes, and refuses what it refuses, as the
// Rust is built (without serde_json's `float_roundtrip`): RFC 8259's grammar, no trailing commas,
// strings of valid UTF-8 without a lone surrogate escape, at most 127 arrays and objects deep,
// any value at the top, nothing but whitespace after it, and no number out of `f64`'s range, by
// serde_json's own arithmetic (`parse_integer` through `f64_from_parts`). A key given twice keeps
// its last value, as `Value`'s map does.
//
// Read as `Value`'s accessors read: a field missing, or `null`, is `null`; of another type than
// its slot keeps, `OTHER`. A scalar slot keeps a string, a boolean (`as_bool`), or a number as
// `as_u64` reads it, a non-negative integer, and only up to 2^53 - 1: past it reads as `OTHER`,
// where the Rust reads it.

/** A value that is there, but is none of what its slot keeps. */
export const OTHER: unique symbol = Symbol("other");

/** What a slot holds. */
export type Slot = null | string | number | boolean | typeof OTHER;

/** A kept string not yet decoded: where it lies is in the scan's offsets. */
const RAW: unique symbol = Symbol("raw");

type Value = Slot | typeof RAW;

export interface ScalarNode {
  readonly kind: "scalar";
  readonly slot: number;
  readonly cap: number;
}

export interface AmongNode {
  readonly kind: "among";
  readonly slot: number;
  readonly strings: ReadonlyArray<string>;
}

export type Node =
  | ScalarNode
  | AmongNode
  | {
      readonly kind: "object";
      readonly fields: ReadonlyArray<{ readonly name: string; readonly node: Node }>;
      readonly slots: ReadonlyArray<number>;
    }
  | {
      readonly kind: "fold";
      readonly item: Node;
      readonly slots: ReadonlyArray<number>;
      readonly itemSlots: ReadonlyArray<number>;
      /** A list began here: its accumulators start over. */
      readonly begin: (s: Array<Slot>) => void;
      /** One item was read into its slots: fold it in. */
      readonly step: (s: Array<Slot>) => void;
    };

const slotsOf = (node: Node): ReadonlyArray<number> =>
  node.kind === "scalar" || node.kind === "among" ? [node.slot] : node.slots;

/** Builds a layout: its nodes, and the slots they write. */
export class Layout {
  size = 0;

  /** A slot of its own, for a fold's accumulator. */
  slot(): number {
    return this.size++;
  }

  /** A string within `cap` bytes as it is written (escaped), or a number. */
  scalar(cap: number): ScalarNode {
    return { kind: "scalar", slot: this.size++, cap };
  }

  /**
   * A list of strings: which of `strings` (at most 30) it holds, as a bit mask, bit i for
   * `strings[i]`.
   */
  among(strings: ReadonlyArray<string>): AmongNode {
    return { kind: "among", slot: this.size++, strings };
  }

  object(fields: { readonly [name: string]: Node }): Node {
    const list = Object.entries(fields).map(([name, node]) => ({ name, node }));
    return { kind: "object", fields: list, slots: list.flatMap((f) => slotsOf(f.node)) };
  }

  /**
   * A list folded item by item into `accumulators`. Its items keep numbers and `among` masks
   * only: a kept string is decoded at the end of the scan, after every item is gone.
   */
  fold(
    item: Node,
    accumulators: ReadonlyArray<number>,
    hooks: { readonly begin: (s: Array<Slot>) => void; readonly step: (s: Array<Slot>) => void },
  ): Node {
    const itemSlots = slotsOf(item);
    return {
      kind: "fold",
      item,
      itemSlots,
      slots: [...accumulators, ...itemSlots],
      begin: hooks.begin,
      step: hooks.step,
    };
  }
}

/** serde_json's recursion limit: the 128th array or object inside another fails. */
export const MAX_DEPTH = 127;

const QUOTE = 0x22;
const BACKSLASH = 0x5c;

/** serde_json's `POW10`: 1e0 to 1e308, each the literal's own double. */
const POW10: ReadonlyArray<number> = Array.from({ length: 309 }, (_, i) => Number(`1e${i}`));
const TWO32 = 4294967296;
const I32_MAX = 2147483647;
const I32_MIN = -2147483648;
const saturate = (n: number): number => Math.min(I32_MAX, Math.max(I32_MIN, n));

const isDigit = (c: number | undefined): c is number => c !== undefined && c >= 0x30 && c <= 0x39;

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

const SIMPLE_ESCAPES: { readonly [c: number]: number } = {
  [QUOTE]: QUOTE,
  [BACKSLASH]: BACKSLASH,
  47: 0x2f,
  98: 0x08,
  102: 0x0c,
  110: 0x0a,
  114: 0x0d,
  116: 0x09,
};

/**
 * Reads the UTF-16 code units of a string already checked, from `i` to `end`, one at a time,
 * without allocating: `next()` gives the next unit, or -1 at the end.
 */
class Units {
  private pending = -1;
  private i = 0;
  private end = 0;
  constructor(private readonly b: Uint8Array) {}

  /** Reads from `i` to `end` next. */
  reset(i: number, end: number): Units {
    this.i = i;
    this.end = end;
    this.pending = -1;
    return this;
  }

  next(): number {
    if (this.pending >= 0) {
      const u = this.pending;
      this.pending = -1;
      return u;
    }
    const b = this.b;
    if (this.i >= this.end) return -1;
    const c = b[this.i] as number;
    if (c === BACKSLASH) {
      const e = b[this.i + 1] as number;
      if (e === 0x75) {
        let v = 0;
        for (let k = 0; k < 4; k++) v = v * 16 + hexDigit(b[this.i + 2 + k]);
        this.i += 6;
        return v;
      }
      this.i += 2;
      return SIMPLE_ESCAPES[e] ?? -1;
    }
    if (c < 0x80) {
      this.i++;
      return c;
    }
    const n = utf8Length(b, this.i);
    let cp: number;
    if (n === 2) cp = ((c & 0x1f) << 6) | ((b[this.i + 1] as number) & 0x3f);
    else if (n === 3)
      cp =
        ((c & 0x0f) << 12) |
        (((b[this.i + 1] as number) & 0x3f) << 6) |
        ((b[this.i + 2] as number) & 0x3f);
    else
      cp =
        ((c & 0x07) << 18) |
        (((b[this.i + 1] as number) & 0x3f) << 12) |
        (((b[this.i + 2] as number) & 0x3f) << 6) |
        ((b[this.i + 3] as number) & 0x3f);
    this.i += n;
    if (cp < 0x10000) return cp;
    const v = cp - 0x10000;
    this.pending = 0xdc00 | (v & 0x3ff);
    return 0xd800 | (v >> 10);
  }
}

/** Whether the checked string at `start` to `end` is `text`, read unit by unit. */
const isText = (u: Units, start: number, end: number, text: string): boolean => {
  u.reset(start, end);
  for (let k = 0; k < text.length; k++) {
    if (u.next() !== text.charCodeAt(k)) return false;
  }
  return u.next() === -1;
};

/** The text of a checked string, in time linear in its length. */
const decode = (u: Units, start: number, end: number): string => {
  u.reset(start, end);
  const parts: Array<string> = [];
  const chunk: Array<number> = [];
  for (let c = u.next(); c >= 0; c = u.next()) {
    chunk.push(c);
    if (chunk.length === 4096) {
      parts.push(String.fromCharCode(...chunk));
      chunk.length = 0;
    }
  }
  parts.push(String.fromCharCode(...chunk));
  return parts.join("");
};

/** The scan of one body. Each method returns `false` on the first byte it refuses. */
class Reader {
  pos = 0;
  /** The end of the last string read: its closing quote. */
  end = 0;
  /** The `as_u64` of the last number read, or `undefined`. */
  u64: number | undefined = undefined;
  readonly values: Array<Value>;
  readonly starts: Int32Array;
  readonly ends: Int32Array;
  readonly units: Units;
  /** The significand of the number being read, `hi * 2^32 + lo`: each step exact. */
  hi = 0;
  lo = 0;

  constructor(
    readonly b: Uint8Array,
    size: number,
  ) {
    this.values = new Array<Value>(size).fill(null);
    this.starts = new Int32Array(size);
    this.ends = new Int32Array(size);
    this.units = new Units(b);
  }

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

  clear(slots: ReadonlyArray<number>): void {
    for (const s of slots) this.values[s] = null;
  }

  /** A value, written into `node`'s slots, or skipped when `node` is `undefined`. */
  value(node: Node | undefined, depth: number): boolean {
    const c = this.b[this.pos];
    switch (c) {
      case 0x7b:
        return this.object(node, depth + 1);
      case 0x5b:
        return this.array(node, depth + 1);
      case QUOTE: {
        const start = this.pos + 1;
        if (!this.string()) return false;
        if (node?.kind === "scalar") {
          if (this.end - start <= node.cap) {
            this.values[node.slot] = RAW;
            this.starts[node.slot] = start;
            this.ends[node.slot] = this.end;
          } else {
            this.values[node.slot] = OTHER;
          }
        } else if (node?.kind === "among") {
          this.values[node.slot] = OTHER;
        }
        return true;
      }
      case 0x74:
        return this.literal("true", node, true);
      case 0x66:
        return this.literal("false", node, false);
      case 0x6e:
        return this.literal("null", node, null);
      default: {
        if (c !== 0x2d && !isDigit(c)) return false;
        if (!this.number()) return false;
        if (node?.kind === "scalar") this.values[node.slot] = this.u64 ?? OTHER;
        else if (node?.kind === "among") this.values[node.slot] = OTHER;
        return true;
      }
    }
  }

  literal(text: string, node: Node | undefined, kept: Slot): boolean {
    for (let k = 0; k < text.length; k++) {
      if (this.b[this.pos + k] !== text.charCodeAt(k)) return false;
    }
    this.pos += text.length;
    if (node?.kind === "scalar") this.values[node.slot] = kept;
    else if (node?.kind === "among") this.values[node.slot] = kept === null ? null : OTHER;
    return true;
  }

  /**
   * A number, by serde_json's arithmetic without `float_roundtrip` (`parse_integer` and what it
   * calls): its significand as a `u64` until the next digit would overflow it, then its
   * exponent; out of range when `f64_from_parts` gives infinity. Sets `u64` for a non-negative
   * integer that fits. Allocates nothing.
   */
  number(): boolean {
    const b = this.b;
    const positive = b[this.pos] !== 0x2d;
    if (!positive) this.pos++;
    this.hi = 0;
    this.lo = 0;
    this.u64 = undefined;
    if (b[this.pos] === 0x30) {
      // One leading zero: a digit after it is refused by what follows a value.
      this.pos++;
    } else if (isDigit(b[this.pos])) {
      while (isDigit(b[this.pos])) {
        if (!this.push((b[this.pos] as number) - 0x30)) {
          // `parse_long_integer`: each further digit is a power of ten.
          let exp = 0;
          while (isDigit(b[this.pos])) {
            this.pos++;
            exp++;
          }
          return this.afterInteger(exp);
        }
        this.pos++;
      }
    } else {
      return false;
    }
    const c = b[this.pos];
    if (c === 0x2e || c === 0x65 || c === 0x45) return this.afterInteger(0);
    if (positive && this.hi < 2097152) this.u64 = this.hi * TWO32 + this.lo;
    return true;
  }

  /** What follows an integer part that is no `u64`, or has a fraction or an exponent. */
  afterInteger(exp: number): boolean {
    const c = this.b[this.pos];
    if (c === 0x2e) return this.decimal(exp);
    if (c === 0x65 || c === 0x45) return this.exponent(exp);
    return this.fromParts(exp);
  }

  /** `significand * 10 + digit`, or `false` past `u64::MAX`: serde_json's `overflow!`. */
  push(d: number): boolean {
    const l = this.lo * 10 + d;
    const h = this.hi * 10 + Math.floor(l / TWO32);
    if (h >= TWO32) return false;
    this.hi = h;
    this.lo = l % TWO32;
    return true;
  }

  /** `parse_decimal`, at the point. */
  decimal(before: number): boolean {
    const b = this.b;
    this.pos++;
    let after = 0;
    while (isDigit(b[this.pos])) {
      if (!this.push((b[this.pos] as number) - 0x30)) {
        // `parse_decimal_overflow`: the digits past the `u64` are dropped.
        while (isDigit(b[this.pos])) this.pos++;
        break;
      }
      this.pos++;
      after--;
    }
    if (after === 0 && !isDigit(b[this.pos - 1])) return false;
    const c = b[this.pos];
    return c === 0x65 || c === 0x45
      ? this.exponent(before + after)
      : this.fromParts(before + after);
  }

  /** `parse_exponent`, at the `e`. */
  exponent(start: number): boolean {
    const b = this.b;
    this.pos++;
    let positiveExp = true;
    if (b[this.pos] === 0x2b) this.pos++;
    else if (b[this.pos] === 0x2d) {
      positiveExp = false;
      this.pos++;
    }
    if (!isDigit(b[this.pos])) return false;
    let exp = (b[this.pos] as number) - 0x30;
    this.pos++;
    while (isDigit(b[this.pos])) {
      const d = (b[this.pos] as number) - 0x30;
      this.pos++;
      if (exp >= 214748364 && (exp > 214748364 || d > 7)) {
        // `parse_exponent_overflow`: infinity refused, the rest is zero.
        if ((this.hi !== 0 || this.lo !== 0) && positiveExp) return false;
        while (isDigit(b[this.pos])) this.pos++;
        return true;
      }
      exp = exp * 10 + d;
    }
    return this.fromParts(saturate(positiveExp ? start + exp : start - exp));
  }

  /** `f64_from_parts`: `false` when the value is out of range. */
  fromParts(exponent: number): boolean {
    let f = this.hi * TWO32 + this.lo;
    let e = exponent;
    for (;;) {
      const pow = e >= -308 && e <= 308 ? POW10[Math.abs(e)] : undefined;
      if (pow !== undefined) {
        if (e >= 0) f *= pow;
        return Number.isFinite(f);
      }
      if (f === 0) return true;
      if (e >= 0) return false;
      f /= 1e308;
      e += 308;
    }
  }

  /** A string at `pos`, checked: `end` is left at its closing quote, `pos` after it. */
  string(): boolean {
    const b = this.b;
    let i = this.pos + 1;
    for (;;) {
      const c = b[i];
      if (c === undefined || c < 0x20) return false;
      if (c === QUOTE) break;
      if (c === BACKSLASH) {
        const e = b[i + 1];
        if (e === 0x75) {
          const unit = this.hex4(i + 2);
          if (unit < 0 || (unit >= 0xdc00 && unit <= 0xdfff)) return false;
          if (unit >= 0xd800 && unit <= 0xdbff) {
            if (b[i + 6] !== BACKSLASH || b[i + 7] !== 0x75) return false;
            const low = this.hex4(i + 8);
            if (low < 0xdc00 || low > 0xdfff) return false;
            i += 12;
          } else {
            i += 6;
          }
        } else if (e !== undefined && SIMPLE_ESCAPES[e] !== undefined) {
          i += 2;
        } else {
          return false;
        }
      } else if (c < 0x80) {
        i++;
      } else {
        const n = utf8Length(b, i);
        if (n === 0) return false;
        i += n;
      }
    }
    this.end = i;
    this.pos = i + 1;
    return true;
  }

  hex4(at: number): number {
    let v = 0;
    for (let k = 0; k < 4; k++) {
      const d = hexDigit(this.b[at + k]);
      if (d < 0) return -1;
      v = v * 16 + d;
    }
    return v;
  }

  object(node: Node | undefined, depth: number): boolean {
    if (depth > MAX_DEPTH) return false;
    const fields = node?.kind === "object" ? node.fields : undefined;
    if (node?.kind === "scalar" || node?.kind === "among") this.values[node.slot] = OTHER;
    this.pos++;
    this.ws();
    if (this.b[this.pos] === 0x7d) {
      this.pos++;
      return true;
    }
    for (;;) {
      if (this.b[this.pos] !== QUOTE) return false;
      const start = this.pos + 1;
      if (!this.string()) return false;
      let field: Node | undefined;
      if (fields !== undefined) {
        for (const f of fields) {
          if (isText(this.units, start, this.end, f.name)) {
            field = f.node;
            break;
          }
        }
      }
      this.ws();
      if (this.b[this.pos] !== 0x3a) return false;
      this.pos++;
      this.ws();
      // A key given again: its last value is the one, as if the first were never there.
      if (field !== undefined) this.clear(slotsOf(field));
      if (!this.value(field, depth)) return false;
      this.ws();
      const c = this.b[this.pos];
      this.pos++;
      if (c === 0x7d) return true;
      if (c !== 0x2c) return false;
      this.ws();
    }
  }

  array(node: Node | undefined, depth: number): boolean {
    if (depth > MAX_DEPTH) return false;
    const fold = node?.kind === "fold" ? node : undefined;
    const among = node?.kind === "among" ? node : undefined;
    if (node?.kind === "scalar") this.values[node.slot] = OTHER;
    if (fold !== undefined) fold.begin(this.values as Array<Slot>);
    let mask = 0;
    this.pos++;
    this.ws();
    if (this.b[this.pos] !== 0x5d) {
      for (;;) {
        if (among !== undefined && this.b[this.pos] === QUOTE) {
          const start = this.pos + 1;
          if (!this.string()) return false;
          for (let k = 0; k < among.strings.length; k++) {
            if (isText(this.units, start, this.end, among.strings[k] as string)) mask |= 1 << k;
          }
        } else if (fold !== undefined) {
          this.clear(fold.itemSlots);
          if (!this.value(fold.item, depth)) return false;
          fold.step(this.values as Array<Slot>);
        } else if (!this.value(undefined, depth)) {
          return false;
        }
        this.ws();
        const c = this.b[this.pos];
        this.pos++;
        if (c === 0x5d) break;
        if (c !== 0x2c) return false;
        this.ws();
      }
    } else {
      this.pos++;
    }
    if (among !== undefined) this.values[among.slot] = mask;
    return true;
  }

  /** The slots, each kept string decoded once. */
  finish(): Array<Slot> {
    return this.values.map((v, s) =>
      v === RAW ? decode(this.units, this.starts[s] as number, this.ends[s] as number) : v,
    );
  }
}

/**
 * The slots `root` keeps of the JSON in `body`, `size` of them as its layout says, or `undefined`
 * when it is not JSON. A top-level value other than an object keeps nothing, as indexing a
 * `Value` that is not one reads `null`.
 */
export const scan = (body: Uint8Array, root: Node, size: number): Array<Slot> | undefined => {
  const r = new Reader(body, size);
  r.ws();
  if (!r.value(root, 0)) return undefined;
  r.ws();
  if (r.pos !== body.length) return undefined;
  return r.finish();
};

/** `as_str`. */
export const str = (v: Slot | undefined): string | undefined =>
  typeof v === "string" ? v : undefined;

/** `as_u64`, up to 2^53 - 1. */
export const u64 = (v: Slot | undefined): number | undefined =>
  typeof v === "number" ? v : undefined;
