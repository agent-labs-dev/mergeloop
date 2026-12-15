// No listed form of a secret reaches a CLI through the relay, generated: every listed form of each
// secret, in every carrier, split at boundary and seeded points, in data that reads as JSON and in
// data that does not. What a CLI reaches is modelled here on its own, not from the proxy's table:
// the relay's output read by a standard event-stream reader (`eventsource-parser`), then every
// string alone, and what each pinned CLI joins (Claude Code a block's text, thinking, signature and
// tool input by `index`; Codex an item's text, summary and arguments by `item_id`), a tool's input
// parsed once joined, and all it joins in order.
import * as Redacted from "effect/Redacted";
import { createParser, type EventSourceMessage } from "eventsource-parser";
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

/** A JSON string literal of `s`: plainly, or every character escaped. */
const literal = (s: string, escaped = false) =>
  escaped
    ? `"${[...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("")}"`
    : JSON.stringify(s);
/** `body`, a JSON object, made to read as JSON no more: a key given twice. */
const broken = (body: string) => `{"_":0,"_":1,${body.slice(1)}`;
const ev = (type: string, body: string, refused: boolean) =>
  `event: ${type}\ndata: ${refused ? broken(body) : body}`;

/** Where a form can sit: split across two events a CLI joins, or whole in one place. */
interface Carrier {
  readonly name: string;
  readonly api: Api;
  /** Two events carrying a form's pieces, which the CLI joins. */
  readonly joined?: (first: string, last: string, refused: boolean) => ReadonlyArray<string>;
  /** One event carrying a whole form, split by the upstream's chunks instead. */
  readonly whole?: (form: string, refused: boolean) => string;
  /** What opens the block (and part) it is in, so that only a secret can stop it. */
  readonly open?: ReadonlyArray<string>;
  /** Whether the relay writes it when nothing in it is a secret: else it is never relayed. */
  readonly relayed: boolean;
  /** Never relayed, and dropped without cutting the stream (a comment, an id). */
  readonly dropped?: true;
}

const delta = (field: string, type: string, p: string, refused: boolean, escaped = false) =>
  ev(
    "content_block_delta",
    `{"type":"content_block_delta","index":0,"delta":{"type":"${type}","${field}":${literal(p, escaped)}}}`,
    refused,
  );
/** A tool's input as JSON text cut in two: the first piece opens a string, the last closes it. */
const input = (p: string, escaped: boolean, last: boolean) => {
  const inner = literal(p, escaped).slice(1, -1);
  return last ? `${inner}"}` : `{"k":"${inner}`;
};
/** A Responses item event, with the part index its kind carries. */
const item = (type: string, field: string, p: string, refused: boolean) => {
  const part = type.includes("summary")
    ? ',"summary_index":0'
    : /output_text|refusal|reasoning_text/.test(type)
      ? ',"content_index":0'
      : "";
  return ev(
    type,
    `{"type":"${type}","sequence_number":1,"item_id":"it_1","output_index":0${part},"${field}":${JSON.stringify(p)}}`,
    refused,
  );
};

/** A Messages block of `type` opened at index 0. */
const block = (type: string, fields: string) =>
  ev(
    "content_block_start",
    `{"type":"content_block_start","index":0,"content_block":{"type":"${type}"${fields}}}`,
    false,
  );
const TEXT = block("text", ',"text":""');
const THINKING = block("thinking", ',"thinking":"","signature":""');
const TOOL = block("tool_use", ',"id":"toolu_1","name":"Bash","input":{}');
/** A Responses item `it_1` of `type` added at output index 0, and the part it opens, if any. */
const added = (type: string, id = "it_1") =>
  ev(
    "response.output_item.added",
    `{"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"id":"${id}","type":"${type}"}}`,
    false,
  );
const partAdded = (kind: "content" | "summary", type: string) =>
  ev(
    `response.${kind === "content" ? "content_part" : "reasoning_summary_part"}.added`,
    `{"type":"response.${kind === "content" ? "content_part" : "reasoning_summary_part"}.added","sequence_number":1,"item_id":"it_1","output_index":0,"${kind}_index":0,"part":{"type":"${type}","text":""}}`,
    false,
  );

const CARRIERS: ReadonlyArray<Carrier> = [
  // Joined by the CLI.
  ...(["plain", "escaped"] as const).map(
    (style): Carrier => ({
      name: `a text delta, ${style}`,
      api: "messages",
      open: [TEXT],
      relayed: true,
      joined: (a, b, r) => [
        delta("text", "text_delta", a, false, style === "escaped"),
        delta("text", "text_delta", b, r, style === "escaped"),
      ],
    }),
  ),
  {
    name: "a block's opening text, then its delta",
    api: "messages",
    relayed: true,
    joined: (a, b, r) => [
      ev(
        "content_block_start",
        `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":${literal(a)}}}`,
        false,
      ),
      delta("text", "text_delta", b, r),
    ],
  },
  {
    name: "a thinking delta",
    api: "messages",
    open: [THINKING],
    relayed: true,
    joined: (a, b, r) => [
      delta("thinking", "thinking_delta", a, false),
      delta("thinking", "thinking_delta", b, r),
    ],
  },
  {
    name: "a signature",
    api: "messages",
    open: [THINKING],
    relayed: true,
    joined: (a, b, r) => [
      delta("signature", "signature_delta", a, false),
      delta("signature", "signature_delta", b, r),
    ],
  },
  {
    name: "a thinking delta, then a text delta",
    api: "messages",
    relayed: true,
    // Two blocks, one after the other: joined only in all the text the CLI joins, in order.
    joined: (a, b, r) => [
      THINKING,
      delta("thinking", "thinking_delta", a, false),
      ev("content_block_stop", '{"type":"content_block_stop","index":0}', false),
      ev(
        "content_block_start",
        '{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
        false,
      ),
      ev(
        "content_block_delta",
        `{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":${literal(b)}}}`,
        r,
      ),
    ],
  },
  ...(["plain", "escaped"] as const).map(
    (style): Carrier => ({
      name: `a tool's partial input, ${style} within`,
      api: "messages",
      open: [TOOL],
      relayed: true,
      joined: (a, b, r) => [
        delta("partial_json", "input_json_delta", input(a, style === "escaped", false), false),
        delta("partial_json", "input_json_delta", input(b, style === "escaped", true), r),
      ],
    }),
  ),
  {
    name: "a Responses text delta, with its obfuscation",
    api: "responses",
    open: [added("message"), partAdded("content", "output_text")],
    relayed: true,
    joined: (a, b, r) => [
      item("response.output_text.delta", "delta", a, false),
      item("response.output_text.delta", "delta", b, r),
    ],
  },
  {
    name: "a Responses reasoning summary",
    api: "responses",
    open: [added("reasoning"), partAdded("summary", "summary_text")],
    relayed: true,
    joined: (a, b, r) => [
      item("response.reasoning_summary_text.delta", "delta", a, false),
      item("response.reasoning_summary_text.delta", "delta", b, r),
    ],
  },
  {
    name: "a Responses function call's arguments",
    api: "responses",
    open: [added("function_call")],
    relayed: true,
    joined: (a, b, r) => [
      item("response.function_call_arguments.delta", "delta", input(a, false, false), false),
      item("response.function_call_arguments.delta", "delta", input(b, false, true), r),
    ],
  },
  // Whole in one value, which the CLI reads on its own.
  {
    name: "a tool's name",
    api: "messages",
    relayed: true,
    whole: (f, r) =>
      ev(
        "content_block_start",
        `{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":${literal(f)},"input":{}}}`,
        r,
      ),
  },
  {
    name: "an item's id",
    api: "responses",
    relayed: true,
    whole: (f, r) =>
      ev(
        "response.output_item.added",
        `{"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"id":${literal(f)},"type":"message"}}`,
        r,
      ),
  },
  {
    name: "a whole call's arguments, escaped",
    api: "responses",
    open: [added("function_call")],
    relayed: true,
    whole: (f, r) =>
      item("response.function_call_arguments.done", "arguments", `{"k":${literal(f, true)}}`, r),
  },
  {
    name: "a finished item's arguments, escaped",
    api: "responses",
    open: [added("function_call", "fc_1")],
    relayed: true,
    whole: (f, r) =>
      ev(
        "response.output_item.done",
        `{"type":"response.output_item.done","sequence_number":1,"output_index":0,"item":{"id":"fc_1","type":"function_call","arguments":${JSON.stringify(`{"k":${literal(f, true)}}`)}}}`,
        r,
      ),
  },
  {
    name: "a finished response's call arguments, escaped",
    api: "responses",
    relayed: true,
    whole: (f, r) =>
      ev(
        "response.completed",
        `{"type":"response.completed","sequence_number":1,"response":{"id":"resp_1","usage":{"input_tokens":10,"output_tokens":5},"output":[{"id":"fc_1","type":"function_call","arguments":${JSON.stringify(`{"k":${literal(f, true)}}`)}}]}}`,
        r,
      ),
  },
  // Never relayed, secret or not: what no CLI reads.
  {
    name: "a comment",
    api: "messages",
    relayed: false,
    dropped: true,
    whole: (f) => `: ${f}\nevent: ping\ndata: {"type":"ping"}`,
  },
  {
    name: "an event's id field",
    api: "messages",
    relayed: false,
    dropped: true,
    whole: (f) => `id: ${f}\nevent: ping\ndata: {"type":"ping"}`,
  },
  // Relayed as any event is, whatever its kind or fields: the raw window sees them whole.
  {
    name: "an event's name",
    api: "messages",
    relayed: true,
    whole: (f, r) => ev(f, `{"type":${literal(f)}}`, r),
  },
  {
    name: "a field no CLI reads",
    api: "messages",
    open: [TEXT],
    relayed: true,
    whole: (f, r) =>
      ev(
        "content_block_delta",
        `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"x"},"x":{"text":${literal(f)}}}`,
        r,
      ),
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

const strings = (v: unknown): Array<string> =>
  typeof v === "string"
    ? [v]
    : Array.isArray(v)
      ? v.flatMap(strings)
      : v !== null && typeof v === "object"
        ? Object.entries(v).flatMap(([k, x]) => [k, ...strings(x)])
        : [];

/** Everything a pinned CLI can read from what the relay wrote, lowercased. */
const views = (api: Api, bytes: Uint8Array): ReadonlyArray<string> => {
  const events: Array<EventSourceMessage> = [];
  createParser({ onEvent: (e) => events.push(e) }).feed(str(bytes));
  const seen: Array<string> = [str(bytes)];
  const joined = new Map<string, string>();
  const order: Array<string> = [];
  const join = (key: string, s: string) => {
    joined.set(key, (joined.get(key) ?? "") + s);
    order.push(s);
  };
  for (const e of events) {
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(e.data) as Record<string, unknown>;
    } catch {
      seen.push(e.data);
      continue;
    }
    seen.push(...strings(v), e.event ?? "", e.id ?? "");
    const d = (v.delta ?? {}) as Record<string, unknown>;
    const block = (v.content_block ?? {}) as Record<string, unknown>;
    if (api === "messages")
      for (const [field, s] of [
        ["text", d.text ?? block.text],
        ["thinking", d.thinking ?? block.thinking],
        ["signature", d.signature ?? block.signature],
        ["input", d.partial_json],
      ] as const)
        if (typeof s === "string") join(`${v.index}:${field}`, s);
    if (api === "responses" && typeof v.delta === "string")
      join(`${v.item_id}:${String(v.type)}`, v.delta);
  }
  for (const s of joined.values()) {
    seen.push(s);
    try {
      seen.push(...strings(JSON.parse(s)));
    } catch {}
  }
  for (const s of seen.slice())
    try {
      seen.push(...strings(JSON.parse(s)));
    } catch {}
  seen.push(order.join(""));
  return seen.map((s) => s.toLowerCase());
};

/** Split points: every one near either end, and a seeded few between. */
const points = (length: number, seed: number) => {
  const at = new Set<number>();
  for (let i = 1; i < Math.min(9, length); i++) at.add(i).add(length - i);
  let x = seed;
  for (let i = 0; i < 8; i++) {
    x = (x * 1_103_515_245 + 12_345) % 2 ** 31;
    at.add(1 + (Math.floor(x / 2 ** 16) % (length - 1)));
  }
  return [...at].filter((p) => p > 0 && p < length);
};

const run = async (c: Carrier, form: string, at: number, refused: boolean) => {
  const before = [OPEN[c.api], ...(c.open ?? [])];
  const events = c.joined
    ? [...before, ...c.joined(form.slice(0, at), form.slice(at), refused)]
    : [...before, (c.whole as NonNullable<Carrier["whole"]>)(form, refused)];
  const bytes = text(`${events.join("\n\n")}\n\n`);
  // A whole form is split by the chunks, at its own characters.
  const cut = c.joined ? bytes.length : str(bytes).indexOf(form) + at;
  const { bytes: got, ended } = await drain(await relay(callOf(c.api), split(bytes, cut)));
  return { seen: views(c.api, got), ended };
};

const FORMS = SECRETS.flatMap((s) =>
  secretForms(s).map((f) => [s === KEY ? "key" : "token", f] as const),
);

describe("no listed form of a secret reaches a CLI, however it is split or carried (review 4 F1, review 6 H1-H3)", () => {
  it("looks for each secret as itself, base64 at three alignments, and hex", () => {
    for (const s of SECRETS) expect(secretForms(s)).toHaveLength(5);
  });

  for (const c of CARRIERS)
    it(`in ${c.name}`, async () => {
      let runs = 0;
      for (const [who, form] of FORMS)
        for (const at of points(form.length, form.length))
          for (const refused of [false, true]) {
            const { seen, ended } = await run(c, form, at, refused);
            runs++;
            const whole = seen.some((v) => v.includes(form.toLowerCase()));
            const label = [who, form.slice(0, 8), at, refused];
            expect([...label, whole]).toEqual([...label, false]);
            // What the CLI joins is stopped at the event that completes it; what reads as no JSON,
            // too. What no CLI reads is never written at all.
            if (c.relayed) expect([...label, ended]).toEqual([...label, "error"]);
          }
      // One character of the form changed: nothing to stop where the CLI reads it.
      const [, form] = FORMS[0] as readonly [string, string];
      const near = `${form.slice(0, 5)}${form[5] === "q" ? "z" : "q"}${form.slice(6)}`;
      const { ended } = await run(c, near, 5, false);
      expect(ended).toBe(c.relayed || c.dropped ? "close" : "error");
      expect(runs).toBeGreaterThan(100);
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
