import * as Redacted from "effect/Redacted";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { describe, expect, it } from "vitest";
import type { Grant } from "../src/grant.ts";
import { type Call, type Ledger, relay } from "../src/relay.ts";
import { drain, text, unkind } from "./upstream.ts";

const KEY = "sk-ant-api03-Q7vX2mN9pL4kR8tY6wE1zA5sD3fG0hJ";
const TOKEN = "job_cmV2aWV3LWVpZ2h0LXNjYW4tdG9rZW4tZm9yLXRlc3Rz";
const mid = Math.floor(KEY.length / 2);
const P1 = KEY.slice(0, mid);
const P2 = KEY.slice(mid);

const uEsc = (s: string) =>
  [...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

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

const parseSse = (bytes: Uint8Array) => {
  const events: Array<EventSourceMessage> = [];
  const parser = createParser({ onEvent: (e) => events.push(e) });
  parser.feed(new TextDecoder("utf-8", { ignoreBOM: false }).decode(bytes));
  return events;
};

const ev = (o: Record<string, unknown>) =>
  `event: ${o.type as string}\ndata: ${JSON.stringify(o)}\n\n`;

const OPEN_M = ev({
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
const OPEN_R = ev({
  type: "response.created",
  sequence_number: 0,
  response: { id: "resp_1", object: "response", status: "in_progress" },
});
const CLOSE_R = ev({
  type: "response.completed",
  sequence_number: 9,
  response: {
    id: "resp_1",
    object: "response",
    status: "completed",
    usage: { input_tokens: 10, output_tokens: 5 },
  },
});

describe("review 8 J2: cross-event field collisions, output_index joins, and post-end deltas", () => {
  it("stops output_text.delta split by reasoning_text.delta on same item_id/content_index", async () => {
    const stream = [
      OPEN_R,
      ev({
        type: "response.output_text.delta",
        sequence_number: 1,
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: P1,
      }),
      ev({
        type: "response.reasoning_text.delta",
        sequence_number: 2,
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: "Z",
      }),
      ev({
        type: "response.output_text.delta",
        sequence_number: 3,
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: P2,
      }),
      CLOSE_R,
    ].join("");
    const { call } = mkCall("responses", openai);
    const res = await relay(
      call,
      unkind({ status: 200, headers: {}, bytes: text(stream) }).response,
    );
    const { bytes, ended } = await drain(res);
    const joined = parseSse(bytes)
      .filter((e) => e.event === "response.output_text.delta")
      .map((e) => (JSON.parse(e.data) as { delta: string }).delta)
      .join("");
    expect([ended, joined.includes(KEY)]).toEqual(["error", false]);
  });

  it("stops function_call_arguments.delta split by mcp_call_arguments.delta on same item_id", async () => {
    const stream = [
      OPEN_R,
      ev({
        type: "response.function_call_arguments.delta",
        sequence_number: 1,
        item_id: "fc_1",
        output_index: 0,
        delta: `{"cmd":"${uEsc(P1)}`,
      }),
      ev({
        type: "response.mcp_call_arguments.delta",
        sequence_number: 2,
        item_id: "fc_1",
        output_index: 0,
        delta: "Z",
      }),
      ev({
        type: "response.function_call_arguments.delta",
        sequence_number: 3,
        item_id: "fc_1",
        output_index: 0,
        delta: `${uEsc(P2)}"}`,
      }),
      CLOSE_R,
    ].join("");
    const { call } = mkCall("responses", openai);
    const res = await relay(
      call,
      unkind({ status: 200, headers: {}, bytes: text(stream) }).response,
    );
    const { bytes, ended } = await drain(res);
    const args = parseSse(bytes)
      .filter((e) => e.event === "response.function_call_arguments.delta")
      .map((e) => (JSON.parse(e.data) as { delta: string }).delta)
      .join("");
    const decoded = (() => {
      try {
        return args ? ((JSON.parse(args) as { cmd?: string }).cmd ?? "") : "";
      } catch {
        return "";
      }
    })();
    expect([ended, decoded.includes(KEY)]).toEqual(["error", false]);
  });
});

describe("review 8 J3: same-chunk model output + error frame never records refusal", () => {
  it("records model-response when output and error frame arrive in one chunk", async () => {
    const chunk = [
      OPEN_M,
      ev({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      ev({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Hello from Claude!" },
      }),
      ev({ type: "error", error: { type: "overloaded_error", message: "overloaded" } }),
    ].join("");
    const { call, outcomes } = mkCall("messages", anthropic);
    const res = await relay(call, new Response(text(chunk), { status: 200 }));
    const { bytes } = await drain(res);
    const sent = new TextDecoder().decode(bytes);
    expect([sent.includes("Hello from Claude!"), outcomes]).toEqual([true, ["model-response"]]);
  });
});

describe("review 8 J4: non-2xx provider error never falls back to cut()", () => {
  it("does not call cut() on a 500 error when settle(0) fails twice", async () => {
    let settleCalls = 0;
    let cutCalls = 0;
    const call: Call = {
      api: "messages",
      grant: anthropic,
      token: TOKEN,
      ledger: {
        settle: async () => {
          settleCalls++;
          if (settleCalls <= 2) throw new Error("transient DO settle failure");
        },
        cut: async () => {
          cutCalls++;
        },
        answered: async () => {},
      },
      abort: () => {},
      endedByJob: () => false,
      writes: "none",
    };
    await relay(call, new Response('{"type":"error"}', { status: 500 })).catch(() => {});
    expect(cutCalls).toBe(0);
  });
});
