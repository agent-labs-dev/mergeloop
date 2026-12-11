// How a tool's partial input reads to the scan cannot be changed by anything sent before it:
// generated over what came before under the same name (stray quotes, half escapes, a `ping` or a
// text carrying the name), each listed form of each secret written in a JSON string plainly or
// escaped (`\uXXXX` in either case, `\/`), split at every point, in each API's carrier.
import { describe, expect, it } from "vitest";
import type { Api } from "../src/grant.ts";
import { secretForms } from "../src/reduce.ts";
import { SecretScan } from "../src/scan.ts";

const KEY = "sk-ant-api03-PLANTED0nested0Q7vX2mN9pL4kR8tY6wE1z";
// One whose base64 holds `/` and `+`, so `\/` is met inside a form.
const ODD = "sk-ant-api03-?>~?>~?>~?>~0123456789";
const TOKEN = "job_bmVzdGVkLXRva2VuLWZvci10aGUtc2Nhbi10ZXN0cy0";

/** What came before, under the same name. */
const PREFIXES = [
  '"',
  "\\",
  "\\u",
  "\\u0",
  "\\u00",
  "\\u007",
  'He said "hi',
  '{"a":"',
  '"}',
  '\\"',
  "\\\\",
];

/** An event carrying `piece` as a tool's partial input, or as something else under the same name. */
const CARRIERS: Readonly<Record<Api, (piece: string, kind: "input" | "ping" | "text") => string>> =
  {
    messages: (p, kind) =>
      JSON.stringify(
        kind === "input"
          ? {
              type: "content_block_delta",
              index: 0,
              delta: { type: "input_json_delta", partial_json: p },
            }
          : kind === "ping"
            ? { type: "ping", partial_json: p }
            : {
                type: "content_block_delta",
                index: 1,
                delta: { type: "text_delta", partial_json: p },
              },
      ),
    responses: (p, kind) =>
      JSON.stringify(
        kind === "input"
          ? { type: "response.function_call_arguments.delta", item_id: "fc_1", delta: p }
          : kind === "ping"
            ? { type: "ping", delta: p }
            : { type: "response.output_text.delta", item_id: "msg_1", delta: p },
      ),
  };

/** A form written into a JSON string: plainly, every character `\u`-escaped (lower or upper), `/` as `\/`. */
const STYLES: Readonly<Record<string, (f: string) => string>> = {
  plain: (f) => f,
  "\\u lower": (f) =>
    [...f].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""),
  "\\u upper": (f) =>
    [...f].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase()}`).join(""),
  "\\/": (f) => f.replaceAll("/", "\\/"),
};

/** The content block an event's data belongs to, as the relay names it (`relay.ts`). */
const blockOf = (data: string) => {
  const v = JSON.parse(data) as Record<string, unknown>;
  const at = (k: string) => (v[k] !== undefined ? JSON.stringify(v[k]) : "");
  return `${v.type as string}\u0000${at("index")}\u0000${at("item_id")}`;
};

const stops = (api: Api, before: ReadonlyArray<string>, pieces: ReadonlyArray<string>) => {
  const scan = new SecretScan([KEY, ODD, TOKEN]);
  for (const data of [...before, ...pieces.map((p) => CARRIERS[api](p, "input"))])
    if (scan.holds(`data: ${data}\n\n`, data, blockOf(data))) return true;
  return false;
};

describe("a tool's partial input reads the same whatever came before it (review 5, G2)", () => {
  const forms = [KEY, ODD, TOKEN].flatMap((s) => secretForms(s));
  it("has `/` in some form, so `\\/` is met", () => {
    expect(forms.some((f) => f.includes("/"))).toBe(true);
  });
  const cases = (["messages", "responses"] as const).flatMap((api) =>
    Object.keys(STYLES).flatMap((style) => [
      { api, style, prefix: "", kind: "input" as const },
      ...PREFIXES.flatMap((prefix) =>
        (["input", "ping", "text"] as const).map((kind) => ({ api, style, prefix, kind })),
      ),
    ]),
  );
  for (const { api, style, prefix, kind } of cases)
    it(`${api}, written ${style}, after ${prefix === "" ? "nothing" : `${JSON.stringify(prefix)} in a ${kind}`}`, () => {
      const write = STYLES[style] as (f: string) => string;
      const before = prefix === "" ? [] : [CARRIERS[api](prefix, kind)];
      let runs = 0;
      for (const form of forms) {
        if (style === "\\/" && !form.includes("/")) continue;
        const json = `{"cmd":"${write(form)}"}`;
        // Every split point of the JSON text the form is written in.
        for (let at = 1; at < json.length; at++) {
          runs++;
          const hit = stops(api, before, [json.slice(0, at), json.slice(at)]);
          expect([form.slice(0, 6), at, hit]).toEqual([form.slice(0, 6), at, true]);
        }
      }
      expect(runs).toBeGreaterThan(40);
    });
});
