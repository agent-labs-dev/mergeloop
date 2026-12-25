// A request body's JSON, read one way only. The proxy checks the value this parser gives and sends
// that value's own encoding upstream, so nothing can be read one way here and another way there:
// - a key twice in one object, at any depth, is refused (`JSON.parse` keeps the last; other
//   parsers keep the first);
// - the bytes must be UTF-8, with no byte-order mark, and a string may not hold a lone surrogate;
// - a number must be finite and, if whole, exact (at most 2^53), so its encoding is its value;
// - nesting deeper than the depth asked for is refused: `MAX_DEPTH` for a request, and
//   `ANSWER_DEPTH` for an answer's event, which may echo a part of the request a level deeper;
// - objects have no prototype, so a key named `__proto__` is a key like any other.
// What is sent is `encode` of the value: `JSON.stringify`, keys in the order they came.

/** A JSON value as `parse` gives it. */
export type Json =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<Json>
  | { readonly [k: string]: Json };

/** Deeper than any recorded request (16), and shallow enough to walk without care. */
export const MAX_DEPTH = 64;

/**
 * How much deeper an answer's event wraps a part of the request it echoes. Every event of the
 * Responses API about money (`response.created`, `.in_progress`, `.queued`, `.completed`,
 * `.incomplete`, `.failed`) carries the `Response`, which echoes the request's `tools`, `text`,
 * `reasoning`, `tool_choice`, `metadata`, `instructions` and `prompt` as its own fields: each part
 * one level below where the request had it (openai/openai-node, `src/resources/responses/
 * responses.ts`: `Response`, `ResponseCreateParamsBase`). The Messages API echoes no part of the
 * request but strings (`model`, `stop_sequence`), so no deeper (anthropics/anthropic-sdk-typescript,
 * `src/resources/messages/messages.ts`: `RawMessageStartEvent`, `RawMessageDeltaEvent`).
 */
export const ECHO_DEPTH = 1;

/** The deepest an answer's event is read: any request this proxy sends, echoed. */
export const ANSWER_DEPTH = MAX_DEPTH + ECHO_DEPTH;

/** Why a body is not JSON as the proxy reads it, and where. */
export interface ParseError {
  readonly at: number;
  readonly why: string;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class Fail extends Error {
  readonly at: number;
  readonly why: string;
  constructor(at: number, why: string) {
    super(why);
    this.at = at;
    this.why = why;
  }
}

/** `bytes` as one JSON value, or why not. */
export const parse = (
  bytes: Uint8Array,
  maxDepth: number = MAX_DEPTH,
): { readonly value: Json } | { readonly error: ParseError } => {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    return { error: { at: 0, why: "not UTF-8" } };
  }
  let i = 0;
  const ws = () => {
    for (;;) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else return;
    }
  };
  const fail = (why: string): never => {
    throw new Fail(i, why);
  };
  const string = (): string => {
    i++;
    let out = "";
    for (;;) {
      if (i >= text.length) fail("an unterminated string");
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        i++;
        return out;
      }
      if (c < 0x20) fail("a control character in a string");
      // A strict UTF-8 decode never gives a lone surrogate: only an escape can name one.
      if (c !== 0x5c) {
        out += text[i];
        i++;
        continue;
      }
      const e = text[i + 1];
      i += 2;
      const simple: Record<string, string> = {
        '"': '"',
        "\\": "\\",
        "/": "/",
        b: "\b",
        f: "\f",
        n: "\n",
        r: "\r",
        t: "\t",
      };
      if (e !== undefined && e in simple) {
        out += simple[e];
        continue;
      }
      if (e !== "u") fail("a bad escape");
      const unit = () => {
        const hex = text.slice(i, i + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("a bad \\u escape");
        i += 4;
        return Number.parseInt(hex, 16);
      };
      const u = unit();
      if (u >= 0xd800 && u <= 0xdbff) {
        if (text.slice(i, i + 2) !== "\\u") fail("a lone surrogate");
        i += 2;
        const low = unit();
        if (!(low >= 0xdc00 && low <= 0xdfff)) fail("a lone surrogate");
        out += String.fromCharCode(u, low);
      } else if (u >= 0xdc00 && u <= 0xdfff) fail("a lone surrogate");
      else out += String.fromCharCode(u);
    }
  };
  const number = (): number => {
    const m = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(text.slice(i, i + 400));
    if (m === null) fail("not a value");
    const raw = (m as RegExpExecArray)[0];
    const n = Number(raw);
    if (!Number.isFinite(n)) fail("a number out of range");
    if (Number.isInteger(n) && !Number.isSafeInteger(n)) fail("a whole number past 2^53");
    i += raw.length;
    return n;
  };
  const value = (depth: number): Json => {
    if (depth > maxDepth) fail("nested too deep");
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      const out: Record<string, Json> = Object.create(null);
      ws();
      if (text[i] === "}") {
        i++;
        return out;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail("a key that is not a string");
        const k = string();
        if (Object.hasOwn(out, k)) fail(`a key twice: ${JSON.stringify(k).slice(0, 64)}`);
        ws();
        if (text[i] !== ":") fail("no colon after a key");
        i++;
        out[k] = value(depth + 1);
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return out;
        }
        fail("an unterminated object");
      }
    }
    if (c === "[") {
      i++;
      const out: Array<Json> = [];
      ws();
      if (text[i] === "]") {
        i++;
        return out;
      }
      for (;;) {
        out.push(value(depth + 1));
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return out;
        }
        fail("an unterminated array");
      }
    }
    if (c === '"') return string();
    for (const [word, v] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return v;
      }
    }
    return number();
  };
  try {
    const v = value(1);
    ws();
    if (i !== text.length) fail("more after the value");
    return { value: v };
  } catch (e) {
    if (e instanceof Fail) return { error: { at: e.at, why: e.why } };
    throw e;
  }
};

const encoder = new TextEncoder();

/** The bytes the proxy sends for `value`: its JSON, keys in the order they came. */
export const encode = (value: Json): Uint8Array => encoder.encode(JSON.stringify(value));

/**
 * `text` within `max` UTF-16 code units, cut at a whole character with a mark: never half of a
 * surrogate pair left at the cut.
 */
export const cutText = (text: string, max: number): string => {
  if (text.length <= max) return text;
  let end = max - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${text.slice(0, end)}…`;
};
