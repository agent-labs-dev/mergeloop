// The second line against a secret in what the proxy writes to the job's CLI: a provider echoing
// the key or the job's token, which no provider is known to do. The property does not rest on it:
// the key reaches the provider only in a header this code adds, the job cannot make it appear in a
// response, and every error and error frame is built here with nothing copied (`reduce.ts`).
//
// Every event the relay sends is handed here whole first, in order; one that would complete a
// secret is not sent. A secret is looked for in each form `secretForms` lists, in any letter case,
// in rolling windows each as long as the longest form:
// - the event's raw text;
// - its data's string values, escapes undone, in the order written; the same without
//   closed-vocabulary values (`ENUM_KEYS`); its property names;
// - per property name, its string values; and per content block and name (but a closed
//   vocabulary), the same read as JSON text, as the CLI joins and parses a tool's input (`JsonText`).
// The relay sends only data that reads as JSON, and only lines any event-stream reader reads as it
// does (`relay.ts`).
//
// Out of reach: any form not on that list (base64 mixing its two alphabets among them); a secret
// with other text between its pieces in every window; JSON text nested in a string twice.
//
// What one stream's scan keeps is bounded by the constants below (`retainedBound`); a stream that
// would need more is stopped, not looked at less.

import { secretForms } from "./reduce.ts";
import { ENUM_KEYS } from "./shape.ts";

/** The most property names with string values one stream's events may carry. */
export const MAX_NAMES = 64;
/** The longest property name looked at, in characters: a longer one stops the stream. */
export const MAX_NAME = 256;
/** The most content blocks and names whose values are read as JSON text (`JsonText`). */
export const MAX_BLOCKS = 256;
/** The longest escape left open between two values: `\uXXX`. */
const OPEN_ESCAPE = 5;

/**
 * The most characters one stream's scan keeps, for secrets whose longest form is `width`: a tail of
 * `width - 1` for each window (four for the event, one per name, one per block and name), each
 * name, each block and name (`MAX_NAME` each part, three parts), and each open escape.
 */
export const retainedBound = (width: number): number =>
  (4 + MAX_NAMES + MAX_BLOCKS) * Math.max(0, width - 1) +
  MAX_NAMES * MAX_NAME +
  MAX_BLOCKS * (4 * MAX_NAME + OPEN_ESCAPE);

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
    this.tail = w.slice(1 - width);
    return false;
  }
}

/**
 * One content block's values under one name read as JSON text (a tool's partial input), as its
 * reader joins them in that block and parses them. Quotes are characters like any other, so where
 * a string begins or ends is never guessed; an escape left open at a value's end is finished by the
 * next value of the same block and name, as the reader's join finishes it. Nothing sent in another
 * block, or under another kind of event, reaches this reading.
 */
class JsonText {
  open = "";
  readonly window = new Window();

  /** Whether `value` completes one of `forms`. */
  feed(forms: ReadonlyArray<string>, width: number, value: string): boolean {
    const [out, open] = undoEscapes(this.open, value);
    if (this.window.completes(forms, width, out)) return true;
    this.open = open;
    return false;
  }
}

/** A secret's forms, lowercased: worked out once a secret, as every call's scan needs them. */
const known = new Map<string, ReadonlyArray<string>>();
const formsOf = (secret: string): ReadonlyArray<string> => {
  let forms = known.get(secret);
  if (forms === undefined) {
    forms = secretForms(secret).map((f) => f.toLowerCase());
    // A few secrets a deployment holds at once: past that, the oldest are worked out again.
    if (known.size >= 64) known.delete(known.keys().next().value as string);
    known.set(secret, forms);
  }
  return forms;
};

/** Whether a property's value is a closed vocabulary: no text a CLI shows. */
const notText = (name: string) => ENUM_KEYS.has(name);

/** Whether a property's values could be JSON text a CLI parses: none of a closed vocabulary. */
const jsonText = (name: string) => !notText(name);

/**
 * The string values of `data`, JSON text that reads as JSON, by the property each sits under (an
 * array's under its own), and every property name, in the order written: not the order an object
 * would give them, which puts names that look like numbers first.
 */
const strings = (data: string, values: Array<readonly [string, string]>, names: Array<string>) => {
  const within: Array<string> = [];
  let name = "";
  for (let i = 0; i < data.length; ) {
    const c = data[i];
    if (c === '"') {
      let end = i + 1;
      while (data[end] !== '"') end += data[end] === "\\" ? 2 : 1;
      const s = JSON.parse(data.slice(i, end + 1)) as string;
      let next = end + 1;
      while (/\s/.test(data[next] ?? "")) next++;
      if (data[next] === ":") {
        names.push(s);
        name = s;
        i = next + 1;
      } else {
        values.push([name, s]);
        i = end + 1;
      }
      continue;
    }
    if (c === "{" || c === "[") within.push(name);
    else if (c === "}" || c === "]") name = within.pop() ?? "";
    i++;
  }
};

export class SecretScan {
  private readonly forms: ReadonlyArray<string>;
  /** The longest listed form of any secret. */
  readonly width: number;
  private readonly event = {
    raw: new Window(),
    strings: new Window(),
    text: new Window(),
    names: new Window(),
  };
  private readonly byName = new Map<string, Window>();
  private readonly byBlock = new Map<string, JsonText>();

  constructor(secrets: ReadonlyArray<string>) {
    this.forms = [...new Set(secrets.flatMap(formsOf))];
    this.width = Math.max(0, ...this.forms.map((f) => f.length));
  }

  /** The characters this scan keeps now: never past `retainedBound(this.width)`. */
  retained(): number {
    let n = Object.values(this.event).reduce((a, w) => a + w.tail.length, 0);
    for (const [name, values] of this.byName) n += name.length + values.tail.length;
    for (const [block, json] of this.byBlock)
      n += block.length + json.window.tail.length + json.open.length;
    return n;
  }

  /**
   * Whether writing the event `raw`, its data `data` (JSON text that reads as JSON; none without
   * data), of content block `block` (its kind, and which block of that kind), would complete a
   * secret in any window, or need more than this scan keeps.
   */
  holds(raw: string, data?: string, block = ""): boolean {
    // No secret, nothing to find, and nothing kept.
    if (this.forms.length === 0) return false;
    const { forms, width } = this;
    if (this.event.raw.completes(forms, width, raw)) return true;
    if (data === undefined) return false;
    const values: Array<readonly [string, string]> = [];
    const names: Array<string> = [];
    strings(data, values, names);
    if (names.some((n) => n.length > MAX_NAME) || block.length > 3 * MAX_NAME) return true;
    if (this.event.strings.completes(forms, width, values.map(([, s]) => s).join(""))) return true;
    const shown = values.filter(([n]) => !notText(n)).map(([, s]) => s);
    if (this.event.text.completes(forms, width, shown.join(""))) return true;
    if (this.event.names.completes(forms, width, names.join(""))) return true;
    for (const [n, s] of values) {
      let own = this.byName.get(n);
      if (own === undefined) {
        if (this.byName.size >= MAX_NAMES) return true;
        own = new Window();
        this.byName.set(n, own);
      }
      if (own.completes(forms, width, s)) return true;
      if (!jsonText(n)) continue;
      const key = `${block}\u0000${n}`;
      let json = this.byBlock.get(key);
      if (json === undefined) {
        if (this.byBlock.size >= MAX_BLOCKS) return true;
        json = new JsonText();
        this.byBlock.set(key, json);
      }
      if (json.feed(forms, width, s)) return true;
    }
    return false;
  }
}
