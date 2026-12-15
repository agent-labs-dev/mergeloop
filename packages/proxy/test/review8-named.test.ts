// Named tests for review 8's surviving mutants (Section D) and J8b: each pins the one behaviour
// the mutant changes.
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import type { Api, Grant } from "../src/grant.ts";
import { type Call, type Ledger, relay } from "../src/relay.ts";
import { utf8Length } from "../src/scan.ts";
import { drain, str, text } from "./upstream.ts";

const KEY = "sk-ant-api03-PLANTED0named8Q7vX2mN9pL4kR8tY6wE1z";
const P1 = KEY.slice(0, 20);
const P2 = KEY.slice(20);
const uEsc = (s: string) =>
  [...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

type V = Record<string, unknown>;
const ev = (v: V) => `event: ${v.type as string}\ndata: ${JSON.stringify(v)}\n\n`;
const grant = (api: Api): Grant => ({
  provider: api === "messages" ? "anthropic" : "openai",
  model: api === "messages" ? "claude-opus-5-5" : "gpt-6.1-sol",
  credential: { kind: "apiKey", key: Redacted.make(KEY) },
});
const LEDGER: Ledger = { settle: async () => {}, cut: async () => {}, answered: async () => {} };
const OPEN: Record<Api, V> = {
  messages: {
    type: "message_start",
    message: { id: "m", usage: { input_tokens: 1, output_tokens: 1 } },
  },
  responses: { type: "response.created", response: { id: "r" } },
};
/** `events` after the opening, relayed: how the CLI's stream ended, and what it read. */
const run = async (api: Api, events: ReadonlyArray<V | string>) => {
  const call: Call = {
    api,
    grant: grant(api),
    token: "job_cmV2aWV3LWVpZ2h0LW5hbWVkLXRlc3RzLTAwMDAw",
    ledger: LEDGER,
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
  const body = [OPEN[api], ...events].map((e) => (typeof e === "string" ? e : ev(e))).join("");
  const { bytes, ended } = await drain(
    await relay(call, new Response(text(body), { status: 200 })),
  );
  return { ended, got: str(bytes) };
};

describe("UTF-8 lengths at each width's edge (M-SC1, M-SC2)", () => {
  it("counts U+007F, U+0080, U+07FF and U+0800 as 1, 2, 2 and 3 bytes", () => {
    expect([utf8Length("\u007f"), utf8Length("\u0080"), utf8Length("߿"), utf8Length("ࠀ")]).toEqual([
      1, 2, 2, 3,
    ]);
    expect([utf8Length("\u007f"), utf8Length("\u0080"), utf8Length("߿"), utf8Length("ࠀ")]).toEqual([
      1, 2, 2, 3,
    ]);
  });
});

describe("each opening text joins its deltas, through the relay (M-AS26..M-AS36)", () => {
  const fn = (type: string, extra: V) => ({ id: `${type}_1`, type, ...extra });
  const at = (id: string) => ({ item_id: id, output_index: 0 });
  const cases: ReadonlyArray<
    readonly [string, Api, (p1: string, p2: string, whole: string) => ReadonlyArray<V>]
  > = [
    [
      "content_block.thinking into thinking_delta (M-AS26)",
      "messages",
      (p1, p2) => [
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: p1, signature: "" },
        },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: p2 } },
      ],
    ],
    [
      "content_block.signature into signature_delta (M-AS26)",
      "messages",
      (p1, p2) => [
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: p1 },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: p2 },
        },
      ],
    ],
    [
      "item.arguments into function-call deltas (M-AS27)",
      "responses",
      (p1, p2) => [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: fn("function_call", { call_id: "c", name: "t", arguments: `{"c":"${p1}` }),
        },
        {
          type: "response.function_call_arguments.delta",
          ...at("function_call_1"),
          delta: `${p2}"}`,
        },
      ],
    ],
    [
      "item.input into custom-tool deltas (M-AS28)",
      "responses",
      (p1, p2) => [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: fn("custom_tool_call", { call_id: "c", name: "t", input: p1 }),
        },
        { type: "response.custom_tool_call_input.delta", ...at("custom_tool_call_1"), delta: p2 },
      ],
    ],
    [
      "item.code into code-interpreter deltas (M-AS29)",
      "responses",
      (p1, p2) => [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: fn("code_interpreter_call", { container_id: "c", code: p1 }),
        },
        {
          type: "response.code_interpreter_call_code.delta",
          ...at("code_interpreter_call_1"),
          delta: p2,
        },
      ],
    ],
    [
      "part.refusal into refusal deltas (M-AS31)",
      "responses",
      (p1, p2) => [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: fn("message", { content: [] }),
        },
        {
          type: "response.content_part.added",
          ...at("message_1"),
          content_index: 0,
          part: { type: "refusal", refusal: p1 },
        },
        { type: "response.refusal.delta", ...at("message_1"), content_index: 0, delta: p2 },
      ],
    ],
    [
      "a summary part's text into summary deltas (M-AS32)",
      "responses",
      (p1, p2) => [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: fn("reasoning", { summary: [] }),
        },
        {
          type: "response.reasoning_summary_part.added",
          ...at("reasoning_1"),
          summary_index: 0,
          part: { type: "summary_text", text: p1 },
        },
        {
          type: "response.reasoning_summary_text.delta",
          ...at("reasoning_1"),
          summary_index: 0,
          delta: p2,
        },
      ],
    ],
    [
      "an escaped secret split in mcp_call_arguments.delta (M-AS33)",
      "responses",
      (p1, p2) => [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: fn("mcp_call", { server_label: "s", name: "t" }),
        },
        {
          type: "response.mcp_call_arguments.delta",
          ...at("mcp_call_1"),
          delta: `{"c":"${uEsc(p1)}`,
        },
        { type: "response.mcp_call_arguments.delta", ...at("mcp_call_1"), delta: `${uEsc(p2)}"}` },
      ],
    ],
    [
      "an escaped whole secret in mcp_call_arguments.done (M-AS34)",
      "responses",
      (_p1, _p2, whole) => [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: fn("mcp_call", { server_label: "s", name: "t" }),
        },
        { type: "response.mcp_call_arguments.delta", ...at("mcp_call_1"), delta: '{"c":"x"}' },
        {
          type: "response.mcp_call_arguments.done",
          ...at("mcp_call_1"),
          arguments: `{"c":"${uEsc(whole)}"}`,
        },
      ],
    ],
    [
      "shell_call_command.added into its .delta (M-AS36)",
      "responses",
      (p1, p2) => [
        { type: "response.output_item.added", output_index: 0, item: fn("shell_call", {}) },
        {
          type: "response.shell_call_command.added",
          output_index: 0,
          command_index: 0,
          command: p1,
        },
        { type: "response.shell_call_command.delta", output_index: 0, command_index: 0, delta: p2 },
      ],
    ],
  ];
  for (const [name, api, make] of cases)
    it(name, async () => {
      const events = make(P1, P2, KEY);
      const r = await run(api, events);
      // Cut at the event that completes it: everything before it sent, and it not.
      const last = JSON.stringify(events.at(-1));
      expect([r.ended, r.got.includes(last), r.got.includes(JSON.stringify(events[0]))]).toEqual([
        "error",
        false,
        true,
      ]);
      // The same with a character of the secret changed is relayed whole.
      const near = `${KEY.slice(0, -1)}Q`;
      expect((await run(api, make(P1, near.slice(20), near))).ended).toBe("close");
    });
});

// A reader of `text_delta` alone across the answer never sees the openings: the scan's channel of
// that kind of event and field (`scan.ts`, (d)) joins the two halves.
describe("known gap: a channel read as one event kind across the answer", () => {
  it("two text blocks' deltas, a non-empty opening between them, are cut", async () => {
    const r = await run("messages", [
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: P1 } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "x" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: P2 } },
      { type: "content_block_stop", index: 1 },
    ]);
    expect(r.ended).toBe("error");
  });
});
