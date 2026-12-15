// The secret scan: a second line, against a provider echoing the key or the job's token into what
// the proxy writes to the job's CLI, which no provider is known to do. The property rests on the
// structural rule: the key reaches the provider only in a header this code adds, and every error
// and error frame is built here with nothing copied (`reduce.ts`).
//
// The relay hands each event here before it writes it, in the order written: the text it will write
// and the data the CLI decodes from it. Rolling windows, each as long as the longest form of a
// secret (`secretForms`: as is, URL-encoded, hex, base64), keeping one character fewer, in any
// letter case, run over the whole stream:
// - (a) the raw text written, across event boundaries, as it is and with JSON escapes undone;
// - (b) every string value of every event, in arrival order; a kind's name (a value named `type`)
//   and an id (named `id`, or ending in `_id`) are left to (a);
// - (c) those values read as JSON text with escapes undone, an escape left open at one value's end
//   finished by the next, so a string that is itself JSON text the CLI parses is covered, whole or
//   split across fragments;
// - (d) one channel per kind of event and path in its data (every item of an array one step): its
//   values in arrival order, as they come and read with escapes undone. A value split across the
//   fragments of one channel, with other text between them in (a) and (b), is caught here.
//
// A whole secret appearing contiguously in (a), (b), (c) or one channel of (d) is caught before
// the event that completes it is written, however it is split across lines, events, fields or
// escapes. **Not caught, and cannot be:** a secret interleaved with other text, spread over an id
// and a text, or transformed beyond the forms `secretForms` knows; JSON text nested in a string
// twice; a channel's fragments once `MAX_CHANNELS` others have been used since (its tail is let
// go).
//
// Memory per stream: four windows; at most `MAX_CHANNELS` channels, each two windows and a name
// of at most `MAX_CHANNEL_NAME` characters; and the one event being read (`MAX_LINE`, `relay.ts`).
// Every tail is copied flat, so none keeps its whole input alive.

import type { Json } from "./json.ts";
import { secretForms } from "./reduce.ts";

/** The most channels one stream's scan keeps: past it, the one used longest ago is let go. */
export const MAX_CHANNELS = 256;
/** The most characters of a channel's name kept: longer names share a channel by their start. */
export const MAX_CHANNEL_NAME = 512;
/** The most secrets whose forms are kept worked out at once, across streams. */
export const KNOWN_SECRETS = 64;

/** The length of `s` in bytes of UTF-8. */
export const utf8Length = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    // A surrogate is half a four-byte character.
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c <= 0xdfff ? 2 : 3;
  }
  return n;
};

/** `s` copied flat: a slice of a long text keeps all of that text alive in the heap. */
const flat = (s: string): string => `${s}_`.slice(0, -1);

const ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

/**
 * `piece` with JSON escapes undone, an escape left open before it (`open`) finished first;
 * and the escape it leaves open. Quotes are characters like any other: where a string begins or
 * ends is never guessed. An escape that is no escape is kept as written.
 */
const undoEscapes = (open: string, piece: string): readonly [string, string] => {
  let out = "";
  let esc = open;
  for (let i = 0; i < piece.length; i++) {
    const c = piece[i] as string;
    if (esc === "") {
      if (c === "\\") esc = c;
      else out += c;
      continue;
    }
    if (esc.length === 1) {
      if (c === "u") {
        esc += c;
        continue;
      }
      const known = ESCAPES[c];
      out += known ?? esc + c;
      esc = "";
      continue;
    }
    if (!/^[0-9a-fA-F]$/.test(c)) {
      // Not an escape after all: what was held is text, and this character is read afresh.
      out += esc;
      esc = "";
      i--;
      continue;
    }
    esc += c;
    if (esc.length === 6) {
      out += String.fromCharCode(Number.parseInt(esc.slice(2), 16));
      esc = "";
    }
  }
  return [out, esc];
};

/** A rolling window over a text that comes in pieces, keeping one character fewer than `width`. */
class Window {
  tail = "";
  /** Whether `text`, after what came before, completes one of `forms`. */
  completes(forms: ReadonlyArray<string>, width: number, text: string): boolean {
    if (text === "") return false;
    const w = this.tail + text.toLowerCase();
    if (forms.some((f) => w.includes(f))) return true;
    // Every secret's hex form is two characters at least: a width is never under two here.
    this.tail = flat(w.slice(1 - width));
    return false;
  }
}

/** A window over values read as JSON text, an escape left open at a value's end carried on. */
class JsonText {
  open = "";
  readonly window = new Window();
  /** Whether `value` completes one of `forms`. */
  completes(forms: ReadonlyArray<string>, width: number, value: string): boolean {
    const [out, open] = undoEscapes(this.open, value);
    if (this.window.completes(forms, width, out)) return true;
    this.open = open;
    return false;
  }
}

/** One channel of (d): its values as they come, and read as JSON text. */
class Channel {
  readonly values = new Window();
  readonly json = new JsonText();
}

/** A secret's forms, lowercased: worked out once a secret, as every call's scan needs them. */
const known = new Map<string, ReadonlyArray<string>>();
const formsOf = (secret: string): ReadonlyArray<string> => {
  let forms = known.get(secret);
  if (forms === undefined) {
    forms = secretForms(secret).map((f) => f.toLowerCase());
    // A few secrets a deployment holds at once: past that, the oldest are worked out again.
    if (known.size >= KNOWN_SECRETS) known.delete(known.keys().next().value as string);
    known.set(secret, forms);
  }
  return forms;
};

/** How many secrets' forms are kept worked out now: never more than `KNOWN_SECRETS`. */
export const knownSecrets = () => known.size;

type Obj = { readonly [k: string]: Json };

/** Every string value in `v`, in the order it is written, with its path (array items `null`). */
const stringsOf = (
  v: Json,
  path: Array<string | null>,
  each: (s: string, path: ReadonlyArray<string | null>) => boolean,
): boolean => {
  if (typeof v === "string") return each(v, path);
  if (v === null || typeof v !== "object") return false;
  const entries: ReadonlyArray<readonly [string | null, Json]> = Array.isArray(v)
    ? (v as ReadonlyArray<Json>).map((x) => [null, x] as const)
    : Object.entries(v as Obj);
  for (const [step, x] of entries) {
    path.push(step);
    const found = stringsOf(x, path, each);
    path.pop();
    if (found) return true;
  }
  return false;
};

/** A kind's name or an id, left to the raw window: the text between two pieces of what the CLI reads. */
const leftToRaw = (name: string | null | undefined): boolean =>
  typeof name === "string" && (name === "type" || name === "id" || name.endsWith("_id"));

/** One stream's scan: what the CLI reads, as written, checked before each event goes. */
export class SecretScan {
  private readonly forms: ReadonlyArray<string>;
  /** The longest listed form of any secret. */
  readonly width: number;
  private readonly raw = new Window();
  private readonly rawJson = new JsonText();
  private readonly strings = new Window();
  private readonly json = new JsonText();
  private readonly channels = new Map<string, Channel>();

  constructor(secrets: ReadonlyArray<string>) {
    this.forms = [...new Set(secrets.flatMap(formsOf))];
    this.width = Math.max(0, ...this.forms.map((f) => f.length));
  }

  /** How many channels this scan keeps now: never more than `MAX_CHANNELS`. */
  channelCount(): number {
    return this.channels.size;
  }

  /**
   * Whether writing `raw`, an event of `kind` whose data the CLI decodes as `data` (its JSON value,
   * or the text itself when it is no JSON), would complete a secret.
   */
  holds(raw: string, kind: string, data: Json): boolean {
    const { forms, width } = this;
    if (forms.length === 0) return false;
    if (this.raw.completes(forms, width, raw)) return true;
    if (this.rawJson.completes(forms, width, raw)) return true;
    return stringsOf(data, [], (s, path) => {
      // Nothing is kept for an empty value: it completes nothing.
      if (s === "" || leftToRaw(path.at(-1))) return false;
      if (this.strings.completes(forms, width, s)) return true;
      if (this.json.completes(forms, width, s)) return true;
      const c = this.channel(kind, path);
      return c.values.completes(forms, width, s) || c.json.completes(forms, width, s);
    });
  }

  /** The channel of `kind` and `path`, made the most recently used; the least, let go past the cap. */
  private channel(kind: string, path: ReadonlyArray<string | null>): Channel {
    const full = JSON.stringify([kind, ...path]);
    const name = full.length > MAX_CHANNEL_NAME ? flat(full.slice(0, MAX_CHANNEL_NAME)) : full;
    const c = this.channels.get(name) ?? new Channel();
    this.channels.delete(name);
    this.channels.set(name, c);
    if (this.channels.size > MAX_CHANNELS)
      this.channels.delete(this.channels.keys().next().value as string);
    return c;
  }
}
