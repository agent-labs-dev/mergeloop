import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { type Api, type Credential, type Grant, UPSTREAMS } from "../src/grant.ts";
import { type Call, type Ledger, relay } from "../src/relay.ts";
import { decide } from "../src/request.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { drain, str, text } from "./upstream.ts";

const KEY = "sk-ant-api03-Q7vX2mN9pL4kR8tY6wE1zA5sD3fG0hJ";
const TOKEN = "job_cmV2aWV3MTAtdG9rZW4tZm9yLXJlcHJvLTAwMDAwMDA";
const shapes = shapesJson as unknown as Shapes;
const ev = (o: Record<string, unknown>) =>
  `event: ${o.type as string}\ndata: ${JSON.stringify(o)}\n\n`;

const mkCall = (
  api: Api,
  credential?: Credential,
): { call: Call; settles: Array<number>; cuts: () => number } => {
  const settles: Array<number> = [];
  let cuts = 0;
  const grant: Grant = {
    provider: api === "messages" ? "anthropic" : "openai",
    model: api === "messages" ? "claude-opus-5-5" : "gpt-6.1-sol",
    credential: credential ?? { kind: "apiKey", key: Redacted.make(KEY) },
  };
  const ledger: Ledger = {
    settle: async (a) => void settles.push(a),
    cut: async () => {
      cuts++;
    },
    answered: async () => {},
  };
  return {
    call: {
      api,
      grant,
      token: TOKEN,
      ledger,
      abort: () => {},
      endedByJob: () => false,
      writes: "none",
    },
    settles,
    cuts: () => cuts,
  };
};

const M_START = ev({
  type: "message_start",
  message: {
    id: "msg_1",
    type: "message",
    role: "assistant",
    content: [],
    model: "claude-opus-5-5",
    usage: { input_tokens: 10, output_tokens: 1 },
  },
});
const M_END =
  ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } }) +
  ev({ type: "message_stop" });
const R_CREATED = ev({
  type: "response.created",
  sequence_number: 0,
  response: { id: "resp_1", object: "response", status: "in_progress" },
});
const R_COMPLETED = ev({
  type: "response.completed",
  sequence_number: 9,
  response: {
    id: "resp_1",
    object: "response",
    status: "completed",
    usage: { input_tokens: 10, output_tokens: 5 },
  },
});

describe("review 10 L1: strict-JSON rejection cuts honest non-usage SSE events", () => {
  it("relays a split UTF-16 surrogate pair across two text_delta events (Claude Code JSON.parse reassembles 🚀)", async () => {
    const stream =
      M_START +
      ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"\\ud83d"}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"\\ude80"}}\n\n' +
      ev({ type: "content_block_stop", index: 0 }) +
      M_END;
    const { call, settles, cuts } = mkCall("messages");
    const { ended } = await drain(await relay(call, new Response(text(stream), { status: 200 })));
    expect([ended, cuts(), settles.length]).toEqual(["close", 0, 1]);
  });

  it("relays a 64-bit integer (> 2^53) in a non-usage Responses metadata/timing event", async () => {
    const stream =
      R_CREATED +
      'event: responsesapi.websocket_timing\ndata: {"type":"responsesapi.websocket_timing","timing_metrics":{"ts_ns":1765790000123456789}}\n\n' +
      R_COMPLETED;
    const { call, settles, cuts } = mkCall("responses");
    const { ended } = await drain(await relay(call, new Response(text(stream), { status: 200 })));
    expect([ended, cuts(), settles.length]).toEqual(["close", 0, 1]);
  });

  it("relays response.created echoing a depth-64 tool schema that passed request.ts (depth 65 on echo)", async () => {
    let deep: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 60; i++) deep = { a: deep };
    const stream =
      ev({
        type: "response.created",
        sequence_number: 0,
        response: {
          id: "resp_1",
          status: "in_progress",
          tools: [{ type: "function", name: "f", parameters: deep }],
        },
      }) + R_COMPLETED;
    const { call, settles, cuts } = mkCall("responses");
    const { ended } = await drain(await relay(call, new Response(text(stream), { status: 200 })));
    expect([ended, cuts(), settles.length]).toEqual(["close", 0, 1]);
  });
});

describe("review 10 L2: decide() must require stream: true on generation routes", () => {
  it("refuses requests omitting stream on /anthropic/v1/messages and /openai/v1/responses", () => {
    const dMsg = decide(
      {
        method: "POST",
        path: "/anthropic/v1/messages?beta=true",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          accept: "application/json",
          "x-app": "cli",
        },
        body: text(
          JSON.stringify({
            model: "claude-opus-5-5",
            max_tokens: 1024,
            messages: [{ role: "user", content: "hi" }],
          }),
        ),
      },
      {
        provider: "anthropic",
        model: "claude-opus-5-5",
        credential: { kind: "apiKey", key: Redacted.make(KEY) },
      },
      shapes,
      UPSTREAMS,
    );
    const dResp = decide(
      {
        method: "POST",
        path: "/openai/v1/responses",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: text(
          JSON.stringify({
            model: "gpt-6.1-sol",
            store: false,
            input: [
              { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
            ],
          }),
        ),
      },
      {
        provider: "openai",
        model: "gpt-6.1-sol",
        credential: { kind: "apiKey", key: Redacted.make(KEY) },
      },
      shapes,
      UPSTREAMS,
    );
    expect([dMsg._tag, dResp._tag]).toEqual(["Refused", "Refused"]);
  });
});

describe("review 10 L3: headerSafe credential containing quote/backslash in id field bypasses raw window", () => {
  it("cuts a whole headerSafe credential containing quote and backslash in item.id", async () => {
    const weirdKey = 'sk-ant-a"b\\c-123456789012345678901234';
    const stream =
      R_CREATED +
      ev({
        type: "response.output_item.done",
        item: { id: weirdKey, type: "message", content: [] },
      }) +
      R_COMPLETED;
    const { call } = mkCall("responses", { kind: "apiKey", key: Redacted.make(weirdKey) });
    const { bytes, ended } = await drain(
      await relay(call, new Response(text(stream), { status: 200 })),
    );
    expect([ended, str(bytes).includes("sk-ant-a")]).toEqual(["error", false]);
  });
});
