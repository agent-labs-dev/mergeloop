// How a provider may write the JSON it echoes: each a valid encoding of the same value, differing
// only in which characters of a string or key it writes as `\u` escapes. Used by `echo.test.ts`
// and `sweeps/echoEncoders.test.ts`.
import type { Json } from "../src/json.ts";

/** Whether a JSON encoder writes the UTF-16 unit `c` as a `\u` escape, besides what it must. */
type Escapes = (c: number) => boolean;

const SHORT: Readonly<Record<number, string>> = {
  8: "\\b",
  9: "\\t",
  10: "\\n",
  12: "\\f",
  13: "\\r",
  34: '\\"',
  92: "\\\\",
};

/** How an encoder writes a number: its shortest round trip, or to 17 significant digits. */
type Numbers = (n: number) => string;
const shortest: Numbers = (n) => JSON.stringify(n);
const digits17: Numbers = (n) => (Number.isInteger(n) ? String(n) : n.toPrecision(17));

const encoder =
  (escapes: Escapes, upper = false, numbers: Numbers = shortest) =>
  (v: Json): string => {
    const u = (c: number) => {
      const h = c.toString(16).padStart(4, "0");
      return `\\u${upper ? h.toUpperCase() : h}`;
    };
    const str = (s: string) => {
      let out = '"';
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (escapes(c)) out += u(c);
        else if (SHORT[c] !== undefined) out += SHORT[c];
        else if (c < 0x20) out += u(c);
        else out += s[i];
      }
      return `${out}"`;
    };
    const walk = (x: Json): string => {
      if (typeof x === "string") return str(x);
      if (typeof x === "number") return numbers(x);
      if (x === null || typeof x !== "object") return JSON.stringify(x);
      if (Array.isArray(x)) return `[${(x as ReadonlyArray<Json>).map(walk).join(",")}]`;
      return `{${Object.entries(x)
        .map(([k, y]) => `${str(k)}:${walk(y as Json)}`)
        .join(",")}}`;
    };
    return walk(v);
  };

/** The encoders: each writes the same value, the escapes its kind chooses. */
export const ENCODERS: ReadonlyArray<readonly [string, (v: Json) => string]> = [
  ["compact UTF-8", (v) => JSON.stringify(v)],
  ["ASCII-only", encoder((c) => c > 0x7f)],
  // Go's `encoding/json` by default: `<`, `>`, `&`, U+2028 and U+2029 escaped.
  [
    "HTML-safe",
    encoder((c) => c === 0x3c || c === 0x3e || c === 0x26 || c === 0x2028 || c === 0x2029),
  ],
  ["everything escaped, lowercase hex", encoder(() => true)],
  ["everything escaped, uppercase hex", encoder(() => true, true)],
  ["numbers to 17 significant digits", encoder(() => false, false, digits17)],
];

/** The content classes a request's echoed strings may hold, one character each. */
export const CLASSES: ReadonlyArray<readonly [string, string]> = [
  ["ASCII letters", "a"],
  ["<", "<"],
  [">", ">"],
  ["&", "&"],
  ["quotes", '"'],
  ["backslashes", "\\"],
  ["a control character", "\u0001"],
  ["line feeds", "\n"],
  ["U+007F", "\u007f"],
  ["U+2028", " "],
  ["U+2029", " "],
  ["a two-byte character", "é"],
  ["a three-byte character", "中"],
  ["a four-byte character", "🚀"],
];
