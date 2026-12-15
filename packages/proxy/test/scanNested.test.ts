// How a tool's partial input reads to the scan cannot be changed by anything relayed before it:
// generated over what came before (stray quotes, half escapes) in the input itself or in another
// field, in the block before it, each listed form of each secret written in a JSON string plainly or
// escaped (`\uXXXX` in either case, `\/`), split near either end and at seeded points, in each
// API's carrier, the scan driven as the relay drives it.
import { describe, expect, it } from "vitest";
import type { Api } from "../src/grant.ts";
import type { Json } from "../src/json.ts";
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

type Kind = "input" | "thinking" | "text";

/** An event carrying `piece` as a tool's partial input, or as another field, in block `i`. */
const CARRIERS: Readonly<Record<Api, (piece: string, kind: Kind, i: number) => string>> = {
  messages: (p, kind, i) =>
    JSON.stringify({
      type: "content_block_delta",
      index: i,
      delta:
        kind === "input"
          ? { type: "input_json_delta", partial_json: p }
          : kind === "thinking"
            ? { type: "thinking_delta", thinking: p }
            : { type: "text_delta", text: p },
    }),
  responses: (p, kind, i) =>
    JSON.stringify(
      kind === "input"
        ? {
            type: "response.function_call_arguments.delta",
            item_id: `it_${i}`,
            output_index: i,
            delta: p,
          }
        : kind === "thinking"
          ? {
              type: "response.reasoning_text.delta",
              item_id: `it_${i}`,
              output_index: i,
              content_index: 0,
              delta: p,
            }
          : {
              type: "response.output_text.delta",
              item_id: `it_${i}`,
              output_index: i,
              content_index: 0,
              delta: p,
            },
    ),
};

/** What opens block `i` of `kind`, and what ends it: its item's part too, on Responses. */
const BLOCKS: Readonly<
  Record<Api, (kind: Kind, i: number) => { open: Array<string>; end: Array<string> }>
> = {
  messages: (kind, index) => ({
    open: [
      JSON.stringify({
        type: "content_block_start",
        index,
        content_block:
          kind === "input"
            ? { type: "tool_use", id: "toolu_1", name: "Bash", input: {} }
            : kind === "thinking"
              ? { type: "thinking", thinking: "", signature: "" }
              : { type: "text", text: "" },
      }),
    ],
    end: [JSON.stringify({ type: "content_block_stop", index })],
  }),
  responses: (kind, i) => {
    const id = `it_${i}`;
    const type = kind === "input" ? "function_call" : kind === "thinking" ? "reasoning" : "message";
    const at = { item_id: id, output_index: i, content_index: 0 };
    const part = { type: kind === "thinking" ? "reasoning_text" : "output_text", text: "" };
    const item = { type: "response.output_item.added", output_index: i, item: { id, type } };
    return {
      open: [
        JSON.stringify(item),
        ...(kind === "input"
          ? []
          : [JSON.stringify({ type: "response.content_part.added", ...at, part })]),
      ],
      end: [
        ...(kind === "input"
          ? []
          : [JSON.stringify({ type: "response.content_part.done", ...at, part })]),
        JSON.stringify({ ...item, type: "response.output_item.done" }),
      ],
    };
  },
};

/**
 * What came before the input, `prefix` in a field of `kind`: in the input block itself, or in a
 * block of its own ended before the input's opens. The input's block is open after it.
 */
const preceding = (api: Api, prefix: string, kind: Kind): Array<string> => {
  if (prefix === "") return BLOCKS[api]("input", 0).open;
  if (kind === "input") return [...BLOCKS[api]("input", 0).open, CARRIERS[api](prefix, kind, 0)];
  const own = BLOCKS[api](kind, 0);
  return [...own.open, CARRIERS[api](prefix, kind, 0), ...own.end, ...BLOCKS[api]("input", 1).open];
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

/** The scan as the relay drives it: each event's text, its kind, and its data. */
const stops = (
  api: Api,
  before: ReadonlyArray<string>,
  pieces: ReadonlyArray<string>,
  block: number,
) => {
  const scan = new SecretScan([KEY, ODD, TOKEN]);
  for (const data of [...before, ...pieces.map((p) => CARRIERS[api](p, "input", block))]) {
    const v = JSON.parse(data) as Json & { type: string };
    if (scan.holds(`data: ${data}\n\n`, v.type, v)) return true;
  }
  return false;
};

/** Split points: every one within an escape's length of either end, and a seeded few between. */
const points = (length: number, seed: number) => {
  const at = new Set<number>();
  for (let i = 1; i < Math.min(8, length); i++) at.add(i).add(length - i);
  let x = seed;
  for (let i = 0; i < 6; i++) {
    x = (x * 1_103_515_245 + 12_345) % 2 ** 31;
    at.add(1 + (Math.floor(x / 2 ** 16) % (length - 1)));
  }
  return [...at].filter((p) => p > 0 && p < length);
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
        (["input", "thinking", "text"] as const).map((kind) => ({ api, style, prefix, kind })),
      ),
    ]),
  );
  for (const { api, style, prefix, kind } of cases)
    it(`${api}, written ${style}, after ${prefix === "" ? "nothing" : `${JSON.stringify(prefix)} in a ${kind}`}`, () => {
      const write = STYLES[style] as (f: string) => string;
      const before = preceding(api, prefix, kind);
      // The input's block: after the prefix's own, when that is another.
      const block = prefix === "" || kind === "input" ? 0 : 1;
      // What came before is relayed on its own, so a stop below is the form's.
      expect(stops(api, before, [], block)).toBe(false);
      // And so are pieces of the input with no secret: only a form stops them.
      expect(stops(api, before, ['{"cmd":"', 'ls"}'], block)).toBe(false);
      let met = 0;
      for (const form of forms) {
        if (style === "\\/" && !form.includes("/")) continue;
        met++;
        let runs = 0;
        const json = `{"cmd":"${write(form)}"}`;
        // Split near either end and at seeded points of the JSON text the form is written in.
        for (const at of points(json.length, json.length)) {
          runs++;
          const hit = stops(api, before, [json.slice(0, at), json.slice(at)], block);
          expect([form.slice(0, 6), at, hit]).toEqual([form.slice(0, 6), at, true]);
        }
        // Both ends (2 × 7 points) and at least one seeded point between.
        expect(runs).toBeGreaterThan(14);
      }
      expect(met).toBeGreaterThan(0);
    });
});
