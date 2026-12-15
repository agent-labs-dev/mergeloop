import * as Redacted from "effect/Redacted";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { describe, expect, it } from "vitest";
import type { Grant } from "../src/grant.ts";
import { type Call, type Ledger, relay } from "../src/relay.ts";
import { drain, text, unkind } from "./upstream.ts";

const KEY = "sk-ant-api03-Q7vX2mN9pL4kR8tY6wE1zA5sD3fG0hJ";
const TOKEN = "job_cmV2aWV3LXNldmVuLXNjYW4tdG9rZW4tZm9yLXRlc3Q";

const anthropic: Grant = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  credential: { kind: "apiKey", key: Redacted.make(KEY) },
};
const openai: Grant = {
  provider: "openai",
  model: "gpt-6.1-sol",
  credential: { kind: "apiKey", key: Redacted.make(KEY) },
};

const mkCall = (api: "messages" | "responses", grant: Grant) => {
  const outcomes: Array<string> = [];
  const ledger: Ledger = {
    settle: async () => {},
    cut: async () => {},
    answered: async (o) => {
      outcomes.push(o);
    },
  };
  const call: Call = {
    api,
    grant,
    token: TOKEN,
    ledger,
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
  return { call, outcomes };
};

const uEsc = (s: string) =>
  [...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

const parseSse = (bytes: Uint8Array) => {
  const events: Array<EventSourceMessage> = [];
  const parser = createParser({ onEvent: (e) => events.push(e) });
  parser.feed(new TextDecoder("utf-8", { ignoreBOM: false }).decode(bytes));
  return events;
};

const OPEN_M =
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","usage":{"input_tokens":10,"output_tokens":1}}}\n\n';
const CLOSE_M =
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
const OPEN_R =
  'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_1","object":"response","status":"in_progress"}}\n\n';
const CLOSE_R =
  'event: response.completed\ndata: {"type":"response.completed","sequence_number":9,"response":{"id":"resp_1","object":"response","status":"completed","usage":{"input_tokens":10,"output_tokens":5}}}\n\n';

describe("review 7 I1: dotted property keys cannot collide with nested table paths", () => {
  it("stops a split plain secret in Messages text_delta despite top-level 'delta.text'", async () => {
    const mid = Math.floor(KEY.length / 2);
    const stream = `${[
      OPEN_M.trim(),
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: KEY.slice(0, mid) }, "delta.text": "Z" })}`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: KEY.slice(mid) } })}`,
      CLOSE_M.trim(),
    ].join("\n\n")}\n\n`;
    const { call } = mkCall("messages", anthropic);
    const res = await relay(
      call,
      unkind({ status: 200, headers: {}, bytes: text(stream) }).response,
    );
    const { bytes, ended } = await drain(res);
    let joined = "";
    for (const e of parseSse(bytes)) {
      const v = JSON.parse(e.data) as { delta?: { text?: string } };
      if (typeof v.delta?.text === "string") joined += v.delta.text;
    }
    expect([ended, joined.includes(KEY)]).toEqual(["error", false]);
  });

  it("stops a split escaped secret in Messages input_json_delta despite top-level 'delta.partial_json'", async () => {
    const mid = Math.floor(KEY.length / 2);
    const p1 = `{"cmd":"${uEsc(KEY.slice(0, mid))}`;
    const p2 = `${uEsc(KEY.slice(mid))}"}`;
    const stream = `${[
      OPEN_M.trim(),
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: p1 }, "delta.partial_json": "Z" })}`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: p2 } })}`,
      CLOSE_M.trim(),
    ].join("\n\n")}\n\n`;
    const { call } = mkCall("messages", anthropic);
    const res = await relay(
      call,
      unkind({ status: 200, headers: {}, bytes: text(stream) }).response,
    );
    const { bytes, ended } = await drain(res);
    let pj = "";
    for (const e of parseSse(bytes)) {
      const v = JSON.parse(e.data) as { delta?: { partial_json?: string } };
      if (typeof v.delta?.partial_json === "string") pj += v.delta.partial_json;
    }
    const decoded = (() => {
      try {
        return pj ? ((JSON.parse(pj) as { cmd?: string }).cmd ?? "") : "";
      } catch {
        return "";
      }
    })();
    expect([ended, decoded.includes(KEY)]).toEqual(["error", false]);
  });
});

describe("review 7 I6: honest real provider responses are not cut by MAX_NAMES or missing table paths", () => {
  it("reads a response.completed carrying 9 function calls in response.output", async () => {
    const output = Array.from({ length: 9 }, (_, i) => ({
      type: "function_call",
      id: `fc_${i}`,
      call_id: `call_${i}`,
      name: "exec_command",
      arguments: '{"cmd":"ls"}',
      status: "completed",
    }));
    const stream = `${OPEN_R}event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      sequence_number: 10,
      response: {
        id: "resp_1",
        object: "response",
        model: "gpt-6.1-sol",
        status: "completed",
        output,
        usage: {
          input_tokens: 100,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 50,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 150,
        },
      },
    })}\n\n`;
    const { call } = mkCall("responses", openai);
    const res = await relay(
      call,
      unkind({ status: 200, headers: {}, bytes: text(stream) }).response,
    );
    expect((await drain(res)).ended).toBe("close");
  });

  it("reads Anthropic content_block_start with caller:{type:'direct'}", async () => {
    const stream = `${OPEN_M}event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: {
        type: "tool_use",
        id: "toolu_1",
        name: "Bash",
        input: {},
        caller: { type: "direct" },
      },
    })}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n${CLOSE_M}`;
    const { call } = mkCall("messages", anthropic);
    const res = await relay(
      call,
      unkind({ status: 200, headers: {}, bytes: text(stream) }).response,
    );
    expect((await drain(res)).ended).toBe("close");
  });

  it("reads Anthropic message_delta with stop_reason:'refusal' and delta.stop_details", async () => {
    const stream = `${OPEN_M}event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: {
        stop_reason: "refusal",
        stop_sequence: null,
        stop_details: { type: "refusal", category: "cyber", explanation: "declined" },
      },
      usage: { output_tokens: 5 },
    })}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`;
    const { call } = mkCall("messages", anthropic);
    const res = await relay(
      call,
      unkind({ status: 200, headers: {}, bytes: text(stream) }).response,
    );
    expect((await drain(res)).ended).toBe("close");
  });

  it("reads OpenAI Responses keepalive events during long reasoning pauses", async () => {
    const stream = `${OPEN_R}event: keepalive\ndata: {"type":"keepalive","sequence_number":1}\n\n${CLOSE_R}`;
    const { call } = mkCall("responses", openai);
    const res = await relay(
      call,
      unkind({ status: 200, headers: {}, bytes: text(stream) }).response,
    );
    expect((await drain(res)).ended).toBe("close");
  });
});
