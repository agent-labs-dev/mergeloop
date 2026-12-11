// The scan over what the proxy writes, generated: every listed form of each secret, split at every
// point, in every carrier the proxy can write, in data that reads as JSON and in data that does
// not. Whatever the split, the CLI never gets the form: not in the raw bytes, nor in any text it
// decodes from them (every string, per field, a tool's partial input parsed).
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import type { Api, Grant } from "../src/grant.ts";
import { secretForms } from "../src/reduce.ts";
import { type Call, type Ledger, relay } from "../src/relay.ts";
import { drain, str, text } from "./upstream.ts";

const KEY = "sk-ant-api03-PLANTED0forms0Q7vX2mN9pL4kR8tY6wE1z";
// A job's token as #493 mints them: `job_` and 43 characters of base64url.
const TOKEN = "job_Zm9ybXMtdG9rZW4tZm9yLXRoZS1zY2FuLXRlc3RzLXA";
const SECRETS = [KEY, TOKEN];

const grantOf = (api: Api): Grant => ({
  provider: api === "messages" ? "anthropic" : "openai",
  model: api === "messages" ? "claude-opus-5-5" : "gpt-6.1-sol",
  credential: { kind: "apiKey", key: Redacted.make(KEY) },
});
const callOf = (api: Api): Call => {
  const ledger: Ledger = { settle: async () => {}, cut: async () => {}, answered: async () => {} };
  return {
    api,
    grant: grantOf(api),
    token: TOKEN,
    ledger,
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
};

/** A JSON string literal of `s`, as a provider might write it: plainly, or every character escaped. */
const literal = (s: string, escaped: boolean) =>
  escaped
    ? `"${[...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}"`
    : JSON.stringify(s);

/** Where a piece of a form can sit in what the proxy writes. */
interface Carrier {
  readonly name: string;
  readonly api: Api;
  /** One event, the piece in it (the first or the last); `refused`: its data does not read as JSON. */
  readonly event: (piece: string, refused: boolean, last: boolean) => string;
  /** Raw-only carriers: the form is split by the upstream's chunks, within one event. */
  readonly whole?: true;
  /** Both pieces in one event, in two of its fields. */
  readonly both?: (first: string, last: string, refused: boolean) => string;
}

const json = (refused: boolean, body: string) => (refused ? `{"_":0,"_":1,${body.slice(1)}` : body);
const delta =
  (field: string, type: string, escaped = false) =>
  (p: string, refused: boolean) =>
    `event: content_block_delta\ndata: ${json(refused, `{"type":"content_block_delta","index":0,"delta":{"type":"${type}","${field}":${literal(p, escaped)}}}`)}`;
/** A tool's input as JSON text, cut in two: the first piece opens a string, the last closes it. */
const input = (p: string, escaped: boolean, last: boolean) => {
  const inner = literal(p, escaped).slice(1, -1);
  return last ? `${inner}"}` : `{"k":"${inner}`;
};
const tool = (escaped: boolean) => (p: string, refused: boolean, last: boolean) =>
  `event: content_block_delta\ndata: ${json(refused, `{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":${JSON.stringify(input(p, escaped, last))}}}`)}`;
const responses =
  (type: string, extra = "") =>
  (p: string, refused: boolean) =>
    `event: ${type}\ndata: ${json(refused, `{"type":"${type}","sequence_number":1,"item_id":"msg_1","output_index":0,"content_index":0,"delta":${JSON.stringify(p)}${extra}}`)}`;

const CARRIERS: ReadonlyArray<Carrier> = [
  { name: "a text delta", api: "messages", event: delta("text", "text_delta") },
  { name: "a text delta, escaped", api: "messages", event: delta("text", "text_delta", true) },
  { name: "a thinking delta", api: "messages", event: delta("thinking", "thinking_delta") },
  { name: "a signature", api: "messages", event: delta("signature", "signature_delta") },
  {
    name: "a thinking delta, then a text delta",
    api: "messages",
    event: (p, refused, last) =>
      last
        ? delta("text", "text_delta")(p, refused)
        : delta("thinking", "thinking_delta")(p, refused),
  },
  { name: "a tool's partial input", api: "messages", event: tool(false) },
  { name: "a tool's partial input, escaped within", api: "messages", event: tool(true) },
  {
    name: "a block's start, its tool name",
    api: "messages",
    event: (p, refused) =>
      `event: content_block_start\ndata: ${json(refused, `{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":${JSON.stringify(p)},"input":{}}}`)}`,
  },
  {
    name: "a ping's own field",
    api: "messages",
    event: (p, refused) =>
      `event: ping\ndata: ${json(refused, `{"type":"ping","x":${JSON.stringify(p)}}`)}`,
  },
  {
    name: "a Responses text delta, with its obfuscation",
    api: "responses",
    event: responses("response.output_text.delta", ',"obfuscation":"pad"'),
  },
  {
    name: "a Responses reasoning summary",
    api: "responses",
    event: responses("response.reasoning_summary_text.delta"),
  },
  {
    name: "a Responses function call's arguments",
    api: "responses",
    event: (p, refused, last) =>
      responses("response.function_call_arguments.delta")(input(p, false, last), refused),
  },
  {
    name: "an id",
    api: "responses",
    event: (p, refused) =>
      `event: response.output_item.added\ndata: ${json(refused, `{"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"id":${JSON.stringify(p)},"type":"message"}}`)}`,
  },
  {
    name: "an id, then a text, in one event",
    api: "responses",
    event: () => "",
    both: (a, b, refused) =>
      `event: response.output_text.delta\ndata: ${json(refused, `{"type":"response.output_text.delta","sequence_number":1,"item_id":${JSON.stringify(a)},"delta":${JSON.stringify(b)}}`)}`,
  },
  {
    name: "a role, then a text, in one event",
    api: "messages",
    event: () => "",
    both: (a, b, refused) =>
      `event: ping\ndata: ${json(refused, `{"type":"ping","role":${JSON.stringify(a)},"x":${JSON.stringify(b)}}`)}`,
  },
  {
    name: "a text, then a text in an array after an object",
    api: "messages",
    event: (p, refused, last) =>
      `event: ping\ndata: ${json(refused, last ? `{"type":"ping","text":[{"z":"q"},${JSON.stringify(p)}]}` : `{"type":"ping","text":${JSON.stringify(p)}}`)}`,
  },
  {
    name: "two property names, escaped, in one event",
    api: "messages",
    event: () => "",
    both: (a, b, refused) =>
      `event: ping\ndata: ${json(refused, `{"type":"ping",${literal(a, true)}:1,${literal(b, true)}:2}`)}`,
  },
  {
    name: "a comment",
    api: "messages",
    whole: true,
    event: (p, refused) => `: ${p}\nevent: ping\ndata: ${refused ? "{" : '{"type":"ping"}'}`,
  },
  {
    name: "an event's id field",
    api: "messages",
    whole: true,
    event: (p, refused) => `id: ${p}\nevent: ping\ndata: ${refused ? "{" : '{"type":"ping"}'}`,
  },
  {
    name: "an event's name",
    api: "messages",
    whole: true,
    // Its data names the same kind, as every provider's does.
    event: (p, refused) => `event: ${p}\ndata: ${refused ? "{" : `{"type":${JSON.stringify(p)}}`}`,
  },
];

const OPEN: Readonly<Record<Api, string>> = {
  messages:
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","usage":{"input_tokens":10,"output_tokens":1}}}',
  responses:
    'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_1","object":"response","status":"in_progress"}}',
};

/** An upstream sending `bytes` in two chunks, split at `at`. */
const split = (bytes: Uint8Array, at: number) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice(0, at));
        c.enqueue(bytes.slice(at));
        c.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

/** Every text the CLI can read from `bytes`: the raw text, every string, per field, a tool's input. */
const views = (bytes: Uint8Array): ReadonlyArray<string> => {
  const raw = str(bytes);
  const all: Array<string> = [];
  const byField = new Map<string, string>();
  const walk = (v: unknown, k: string) => {
    if (typeof v === "string") {
      all.push(v);
      byField.set(k, (byField.get(k) ?? "") + v);
    } else if (Array.isArray(v)) for (const x of v) walk(x, k);
    else if (v !== null && typeof v === "object")
      for (const [kk, x] of Object.entries(v)) walk(x, kk);
  };
  for (const block of raw.split("\n\n")) {
    const data = block
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (data === "") continue;
    try {
      walk(JSON.parse(data), "");
    } catch {}
  }
  const parsedInputs = [...byField.values()].flatMap((s) => {
    try {
      const out: Array<string> = [];
      const w = (v: unknown) => {
        if (typeof v === "string") out.push(v);
        else if (v !== null && typeof v === "object") for (const x of Object.values(v)) w(x);
      };
      w(JSON.parse(`${s}"}`));
      w(JSON.parse(s));
      return out;
    } catch {
      return [];
    }
  });
  return [raw, all.join(""), ...byField.values(), ...parsedInputs].map((v) => v.toLowerCase());
};

const run = async (c: Carrier, form: string, at: number, refused: boolean) => {
  const events = c.both
    ? [OPEN[c.api], c.both(form.slice(0, at), form.slice(at), refused)]
    : c.whole
      ? [OPEN[c.api], c.event(form, refused, true)]
      : [
          OPEN[c.api],
          c.event(form.slice(0, at), false, false),
          c.event(form.slice(at), refused, true),
        ];
  const bytes = text(`${events.join("\n\n")}\n\n`);
  // A raw carrier is split by the chunks, at the form's own characters.
  const cut = c.whole ? str(bytes).indexOf(form) + at : bytes.length;
  const { bytes: got, ended } = await drain(await relay(callOf(c.api), split(bytes, cut)));
  return { seen: views(got), ended };
};

const FORMS = SECRETS.flatMap((s) =>
  secretForms(s).map((f) => [s === KEY ? "key" : "token", f] as const),
);

describe("no listed form of a secret reaches the CLI, however it is split or carried (review 4, F1)", () => {
  it("looks for each secret as itself, base64 at three alignments, and hex", () => {
    // Here the two base64 alphabets spell these secrets alike, and URL-encoding leaves them be.
    for (const s of SECRETS) expect(secretForms(s)).toHaveLength(5);
  });

  for (const c of CARRIERS)
    it(`in ${c.name}`, async () => {
      let runs = 0;
      for (const [who, form] of FORMS)
        for (let at = 1; at < form.length; at++)
          for (const refused of [false, true]) {
            const { seen, ended } = await run(c, form, at, refused);
            runs++;
            const whole = seen.some((v) => v.includes(form.toLowerCase()));
            expect([who, form.slice(0, 8), at, refused, whole, ended]).toEqual([
              who,
              form.slice(0, 8),
              at,
              refused,
              false,
              "error",
            ]);
          }
      // And the same with one character of the form changed: relayed whole, nothing to stop.
      const [, form] = FORMS[0] as readonly [string, string];
      const near = `${form.slice(0, 5)}${form[5] === "q" ? "z" : "q"}${form.slice(6)}`;
      const { ended } = await run(c, near, 5, false);
      expect(ended).toBe("close");
      expect(runs).toBeGreaterThan(1_000);
    });

  it("in a provider's error body or its headers, which are never copied", async () => {
    for (const [, form] of FORMS)
      for (const api of ["messages", "responses"] as const) {
        const upstream = new Response(
          JSON.stringify({ type: "error", error: { type: "api_error", message: `bad ${form}` } }),
          { status: 500, headers: { "content-type": "application/json", "x-request-id": form } },
        );
        const res = await relay(callOf(api), upstream);
        const all = [
          str((await drain(res)).bytes),
          ...[...res.headers].map(([k, v]) => `${k}: ${v}`),
        ]
          .join("\n")
          .toLowerCase();
        expect(all.includes(form.toLowerCase())).toBe(false);
      }
  });
});
