// The second line against a secret in what the proxy writes to the job's CLI: a provider echoing
// the key or the job's token, which no provider is known to do. The property does not rest on it:
// the key reaches the provider only in a header this code adds, the job cannot make it appear in a
// response, and every error and error frame is built here with nothing copied (`reduce.ts`).
//
// It looks at what is written, not at what the proxy understood of it. Every event of a stream is
// handed here whole, before it is sent, in the order it is sent; one that would complete a secret
// is not sent, and the stream is stopped. A secret is looked for in each form `secretForms` lists
// (and in no other), in any letter case, in each of these, each a rolling window as long as the
// longest form, so no listed form can outrun it:
// - the raw text of every event: its fields, comments, ids and names as written;
// - the concatenation of every string value the events' data carries, escapes undone, whatever
//   field it sits in, in the order written;
// - the same, but for the values of a closed vocabulary (a `type`, a `role`: `ENUM_KEYS`), which no
//   CLI shows as text: so a secret split across two texts the CLI shows one after the other
//   (`thinking`, then `text`) is whole here;
// - the concatenation of every property name;
// - per property name, the concatenation of the string values under it, so that strings in other
//   fields (Responses' `obfuscation`, a `ping`'s strings) do not break up a text the CLI joins;
// - per property name, those values read once more as JSON text, their string literals decoded
//   as they arrive, so that a tool's partial input (`partial_json`, Responses' argument deltas),
//   which the CLI parses once whole, is seen as the CLI will see it.
// An event's data is only ever looked at once it reads as JSON (`json.ts`); data that does not is
// not sent at all (`relay.ts`). A stream naming more than `MAX_NAMES` property names is stopped
// rather than looked at less.
//
// Out of its reach, by construction: any form not on the list; a secret with other text between
// its pieces within every window above (a piece in one field, other strings, the rest in another
// field); JSON text nested in a string more than once.

import { secretForms } from "./reduce.ts";
import { ENUM_KEYS } from "./shape.ts";

/** The most property names a stream's events may carry, each a window of its own. */
export const MAX_NAMES = 256;

/** The characters of the JSON string literals in a text that comes in pieces, decoded as they come. */
class Literals {
  private inString = false;
  /** An escape begun and not yet whole, from its backslash. */
  private escape = "";

  /** The decoded characters of string literals in `piece`, carrying an open literal over. */
  feed(piece: string): string {
    let out = "";
    for (const c of piece) {
      if (!this.inString) {
        if (c === '"') this.inString = true;
        continue;
      }
      if (this.escape !== "") {
        this.escape += c;
        if (this.escape.length === 2 && this.escape[1] !== "u") {
          out += ESCAPES[this.escape[1] as string] ?? "";
          this.escape = "";
        } else if (this.escape.length === 6) {
          const h = this.escape.slice(2);
          out += /^[0-9a-fA-F]{4}$/.test(h) ? String.fromCharCode(Number.parseInt(h, 16)) : "";
          this.escape = "";
        }
        continue;
      }
      if (c === "\\") this.escape = c;
      else if (c === '"') this.inString = false;
      else out += c;
    }
    return out;
  }
}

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

/** Whether a property's value is a closed vocabulary: no text a CLI shows. */
const notText = (name: string) => ENUM_KEYS.has(name);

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
  /** The longest listed form of any secret: each window keeps one character fewer. */
  readonly width: number;
  private readonly tails = new Map<string, string>();
  private readonly literals = new Map<string, Literals>();

  constructor(secrets: ReadonlyArray<string>) {
    this.forms = [...new Set(secrets.flatMap(secretForms).map((f) => f.toLowerCase()))];
    this.width = Math.max(0, ...this.forms.map((f) => f.length));
  }

  /** Whether `text`, added to window `channel`, completes a form there. */
  private completes(channel: string, text: string): boolean {
    if (text === "") return false;
    const w = (this.tails.get(channel) ?? "") + text.toLowerCase();
    if (this.forms.some((f) => w.includes(f))) return true;
    this.tails.set(channel, w.slice(-Math.max(0, this.width - 1)));
    return false;
  }

  /**
   * Whether writing the event `raw`, its data `data` (JSON text that reads as JSON; none without
   * data), would complete a secret in any window, or name more property names than are looked at.
   */
  holds(raw: string, data?: string): boolean {
    if (this.completes("raw", raw)) return true;
    if (data === undefined) return false;
    const values: Array<readonly [string, string]> = [];
    const names: Array<string> = [];
    strings(data, values, names);
    if (this.completes("strings", values.map(([, s]) => s).join(""))) return true;
    const shown = values.filter(([n]) => !notText(n)).map(([, s]) => s);
    if (this.completes("text", shown.join(""))) return true;
    if (this.completes("names", names.join(""))) return true;
    const byName = new Map<string, string>();
    for (const [n, s] of values) byName.set(n, (byName.get(n) ?? "") + s);
    for (const [n, s] of byName) {
      let lit = this.literals.get(n);
      if (lit === undefined) {
        if (this.literals.size >= MAX_NAMES) return true;
        lit = new Literals();
        this.literals.set(n, lit);
      }
      if (this.completes(`name:${n}`, s) || this.completes(`json:${n}`, lit.feed(s))) return true;
    }
    return false;
  }
}
