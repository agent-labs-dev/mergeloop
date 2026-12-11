// The second line against a credential in a successful stream: a provider echoing one into model
// output, which no provider is known to do. The property does not rest on it. The key reaches the
// provider only in a header this code adds, the job cannot make it appear in a response, and every
// error and error frame is built here with nothing copied (`reduce.ts`).
//
// What it sees: the stream in the order it is sent, through two rolling windows, each long enough to
// hold any form of the longest secret:
// - the raw text of every event sent to the CLI;
// - the text the CLI decodes from them: every string value of each event's data, escapes decoded,
//   in arrival order, whatever event or field it is in. Values that are a closed vocabulary (a
//   `type`, a `role`: `ENUM_KEYS`) or a provider's id (`id`, `item_id`, …) are left out of this
//   window, as no CLI shows them as text; they are in the raw window.
// Each window is also read with JSON escapes undone, so an escape split across pieces (a tool's
// partial input) is joined. A whole secret, in any form `holdsSecret` knows, that appears
// contiguously in either window is caught before the event that completes it is sent, however the
// provider split it across lines, events, fields or escapes.
//
// What it does not see, and cannot: a secret interleaved with other text (one letter per word),
// spread over an id and a text, or transformed beyond those forms (reversed, encoded twice).

import type { Json } from "./json.ts";
import { holdsSecret } from "./reduce.ts";
import { ENUM_KEYS } from "./shape.ts";

/** JSON string escapes undone: `\u0073` is `s`, `\"` is `"`. */
const unescaped = (s: string): string =>
  s
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)))
    .replace(/\\(["\\/])/g, "$1");

/** Whether a field's value is a closed vocabulary or an id: no text a CLI shows. */
const notText = (key: string) => ENUM_KEYS.has(key) || /(^|_)id$/.test(key);

/** The string values of `v` a CLI decodes as text, in order. */
const texts = (v: Json, key = ""): Array<string> => {
  if (typeof v === "string") return notText(key) ? [] : [v];
  if (Array.isArray(v)) return v.flatMap((x) => texts(x as Json));
  if (v !== null && typeof v === "object")
    return Object.entries(v).flatMap(([k, x]) => texts(x as Json, k));
  return [];
};

export class SecretScan {
  private raw = "";
  private text = "";
  private readonly secrets: ReadonlyArray<string>;
  /** The longest any form of a secret can be, escapes included: what each window keeps. */
  readonly width: number;
  constructor(secrets: ReadonlyArray<string>) {
    this.secrets = secrets;
    this.width = 6 * Math.max(0, ...secrets.map((s) => s.length)) + 8;
  }

  /** Whether the event about to be sent, `raw` with its data's value `data`, completes a secret. */
  holds(raw: string, data: Json | undefined): boolean {
    const found = (s: string) =>
      holdsSecret(s, this.secrets) || holdsSecret(unescaped(s), this.secrets);
    const r = this.raw + raw;
    const t = this.text + (data === undefined ? "" : texts(data).join(""));
    if (found(r) || found(t)) return true;
    this.raw = r.slice(-this.width);
    this.text = t.slice(-this.width);
    return false;
  }
}
