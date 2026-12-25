// Rust `str` semantics the port needs where JavaScript's built-ins differ. Internal: not
// exported from the package.
import * as Option from "effect/Option";

/**
 * Rust's `char::is_whitespace`: the Unicode `White_Space` property. Unlike JavaScript's `\s`, it
 * holds U+0085 and not U+FEFF.
 */
export const isWhitespace = (c: string): boolean => {
  const cp = c.codePointAt(0) ?? 0;
  return (
    (cp >= 0x09 && cp <= 0x0d) ||
    cp === 0x20 ||
    cp === 0x85 ||
    cp === 0xa0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000
  );
};

// Every `White_Space` code point is in the BMP, one UTF-16 unit, and no half of a surrogate pair
// is one: scanning by unit is scanning by char, and holds no copy of the input.
const start = (s: string): number => {
  let i = 0;
  while (i < s.length && isWhitespace(s[i] as string)) i++;
  return i;
};
const end = (s: string, from: number): number => {
  let n = s.length;
  while (n > from && isWhitespace(s[n - 1] as string)) n--;
  return n;
};

/** Rust's `str::trim_start`. */
export const trimStart = (s: string): string => s.slice(start(s));

/** Rust's `str::trim_end`. */
export const trimEnd = (s: string): string => s.slice(0, end(s, 0));

/** Rust's `str::trim`. JavaScript's `trim` also strips U+FEFF, and keeps U+0085. */
export const trim = (s: string): string => {
  const from = start(s);
  return s.slice(from, end(s, from));
};

/** Rust's `str::split_whitespace`. */
export const splitWhitespace = (s: string): Array<string> => {
  const words: Array<string> = [];
  let word = "";
  for (const c of s) {
    if (isWhitespace(c)) {
      if (word !== "") words.push(word);
      word = "";
    } else {
      word += c;
    }
  }
  if (word !== "") words.push(word);
  return words;
};

/** Rust's `str::lines`: split on `\n`, drop a `\r` before it, no empty last line. */
export const lines = (s: string): Array<string> => {
  if (s === "") return [];
  const parts = s.split("\n");
  const last = parts.length - 1;
  if (parts[last] === "") parts.pop();
  return parts.map((line, i) => (i < last && line.endsWith("\r") ? line.slice(0, -1) : line));
};

/** Rust's `str::to_ascii_lowercase`: only `A`–`Z` change. */
export const asciiLowercase = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Rust's `str::eq_ignore_ascii_case`: only `A`–`Z` fold. */
export const eqIgnoreAsciiCase = (a: string, b: string): boolean =>
  asciiLowercase(a) === asciiLowercase(b);

/**
 * Rust's `Ord` for `String`: byte order of UTF-8, which is code point order. JavaScript's `<`
 * compares UTF-16 units, which puts U+E000–U+FFFF after the astral planes.
 */
export const compareCodePoints = (a: string, b: string): -1 | 0 | 1 => {
  const as = [...a];
  const bs = [...b];
  for (let i = 0; i < Math.min(as.length, bs.length); i++) {
    const d = (as[i]?.codePointAt(0) ?? 0) - (bs[i]?.codePointAt(0) ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return as.length < bs.length ? -1 : as.length > bs.length ? 1 : 0;
};

/** `s` as UTF-8, as a Rust `str` holds it. A lone surrogate, which no Rust string holds, is U+FFFD. */
export const utf8 = (s: string): Array<number> => {
  const bytes: Array<number> = [];
  for (const ch of s) {
    let c = ch.codePointAt(0) ?? 0xfffd;
    if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    else
      bytes.push(
        0xf0 | (c >> 18),
        0x80 | ((c >> 12) & 0x3f),
        0x80 | ((c >> 6) & 0x3f),
        0x80 | (c & 0x3f),
      );
  }
  return bytes;
};

/** Rust's `str::len`: the length in UTF-8 bytes, `utf8(s).length` without the array. */
export const utf8Len = (s: string): number => {
  let n = 0;
  for (const c of s) {
    const cp = c.codePointAt(0) ?? 0;
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
};

/** Rust's `u32::from_str`: ASCII digits after an optional `+`, at most `u32::MAX`. */
export const parseU32 = (s: string): Option.Option<number> => {
  if (!/^\+?[0-9]+$/.test(s)) return Option.none();
  const n = BigInt(s.replace(/^\+/, ""));
  return n <= 0xffffffffn ? Option.some(Number(n)) : Option.none();
};

/**
 * Rust's `f64::from_str`: an optional sign, then `inf`, `infinity` or `nan` in any case, or
 * decimal digits with an optional point and exponent. No whitespace, hex or `Infinity`-only
 * spelling, unlike `Number`.
 */
export const parseF64 = (s: string): Option.Option<number> => {
  const m =
    /^([+-]?)(?:(inf|infinity)|(nan)|((?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?))$/i.exec(s);
  if (m === null) return Option.none();
  const negative = m[1] === "-";
  if (m[2] !== undefined) return Option.some(negative ? -Infinity : Infinity);
  if (m[3] !== undefined) return Option.some(Number.NaN);
  // `Number` rounds a decimal string to the nearest double, as Rust does.
  return Option.some(Number(s));
};

/**
 * Rust's `{:?}` of a `str`: quoted, with `\0 \t \r \n \\ \"` escaped, and as `\u{hex}` every
 * other char Rust does not print: controls, format and private-use chars, unassigned code points,
 * separators other than the space, and grapheme extenders.
 */
export const debugStr = (s: string): string => {
  let out = '"';
  for (const c of s) {
    const cp = c.codePointAt(0) ?? 0;
    switch (c) {
      case "\0":
        out += "\\0";
        break;
      case "\t":
        out += "\\t";
        break;
      case "\r":
        out += "\\r";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\\":
        out += "\\\\";
        break;
      case '"':
        out += '\\"';
        break;
      default:
        out +=
          c !== " " && /[\p{C}\p{Zl}\p{Zp}\p{Zs}\p{Grapheme_Extend}]/u.test(c)
            ? `\\u{${cp.toString(16)}}`
            : c;
    }
  }
  return `${out}"`;
};
