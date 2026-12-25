import * as Redacted from "effect/Redacted";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { describe, expect, it } from "vitest";
import type { Grant } from "../src/grant.ts";
import { type Call, type Ledger, relay } from "../src/relay.ts";
import { drain, text, unkind } from "./upstream.ts";

const KEY = "sk-ant-api03-Q7vX2mN9pL4kR8tY6wE1zA5sD3fG0hJ";
const TOKEN = "job_cmV2aWV3LXNpeC1zY2FuLXRva2VuLWZvci10ZXN0cw";
const RAW_ERR = "PLANTED0provider0error0text";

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

const concatBytes = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const out = new Uint8Array(parts.reduce((a, b) => a + b.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const OPEN_M =
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","usage":{"input_tokens":10,"output_tokens":1}}}\n\n';
const CLOSE_M =
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
const OPEN_R =
  'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_1","object":"response","status":"in_progress"}}\n\n';
const CLOSE_R =
  'event: response.completed\ndata: {"type":"response.completed","sequence_number":9,"response":{"id":"resp_1","object":"response","status":"completed","usage":{"input_tokens":10,"output_tokens":5}}}\n\n';

describe("review 6 H1: per-line UTF-8 decoding matches standard SSE readers", () => {
  it("cuts a stream carrying a UTF-8 BOM on a later event line", async () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
    const bytes = concatBytes([
      text(OPEN_M),
      text("event: error\n"),
      bom,
      text(
        `event: ping\ndata: {"type":"ping","error":{"type":"api_error","message":"${RAW_ERR}"}}\n\n`,
      ),
      text(CLOSE_M),
    ]);
    const { call } = mkCall("messages", anthropic);
    const res = await relay(call, unkind({ status: 200, headers: {}, bytes }).response);
    const { bytes: got, ended } = await drain(res);
    const errs = parseSse(got).filter((e) => e.event === "error");
    expect([ended, errs.some((e) => e.data.includes(RAW_ERR))]).toEqual(["error", false]);
  });

  it("cuts a stream carrying invalid UTF-8 bytes in data", async () => {
    const bytes = concatBytes([
      text(OPEN_M),
      text(
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"',
      ),
      new Uint8Array([0xff, 0xfe, 0x80]),
      text('"}}\n\n'),
      text(CLOSE_M),
    ]);
    const { call } = mkCall("messages", anthropic);
    const res = await relay(call, unkind({ status: 200, headers: {}, bytes }).response);
    const { ended } = await drain(res);
    expect(ended).toBe("error");
  });
});

describe("review 6 H2: block identity matches what each API's CLI joins on", () => {
  it("stops an escaped secret in Messages input_json_delta even when item_id varies", async () => {
    const mid = Math.floor(KEY.length / 2);
    const p1 = `{"cmd":"${uEsc(KEY.slice(0, mid))}`;
    const p2 = `${uEsc(KEY.slice(mid))}"}`;
    const stream = `${[
      OPEN_M.trim(),
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, item_id: "a", delta: { type: "input_json_delta", partial_json: p1 } })}`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, item_id: "b", delta: { type: "input_json_delta", partial_json: p2 } })}`,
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
      const v = JSON.parse(e.data) as { index?: number; delta?: { partial_json?: string } };
      if (v.index === 0 && typeof v.delta?.partial_json === "string") pj += v.delta.partial_json;
    }
    // What the CLI got of the input, if it reads as JSON once joined: half of it does not.
    const decoded = (() => {
      try {
        return pj ? ((JSON.parse(pj) as { cmd?: string }).cmd ?? "") : "";
      } catch {
        return "";
      }
    })();
    expect([ended, decoded.includes(KEY)]).toEqual(["error", false]);
  });

  it("stops an escaped secret in Responses function_call_arguments.delta even when index varies", async () => {
    const mid = Math.floor(KEY.length / 2);
    const p1 = `{"cmd":"${uEsc(KEY.slice(0, mid))}`;
    const p2 = `${uEsc(KEY.slice(mid))}"}`;
    const stream = `${[
      OPEN_R.trim(),
      `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, index: 1, delta: p1 })}`,
      `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, index: 2, delta: p2 })}`,
      CLOSE_R.trim(),
    ].join("\n\n")}\n\n`;
    const { call } = mkCall("responses", openai);
    const res = await relay(
      call,
      unkind({ status: 200, headers: {}, bytes: text(stream) }).response,
    );
    const { bytes, ended } = await drain(res);
    let args = "";
    for (const e of parseSse(bytes)) {
      const v = JSON.parse(e.data) as { item_id?: string; delta?: string };
      if (v.item_id === "fc_1" && typeof v.delta === "string") args += v.delta;
    }
    // What the CLI got of the arguments, if they read as JSON once joined: half of them do not.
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

describe("review 6 H3: sibling objects do not separate values at the CLI's path", () => {
  it("stops a split plain secret in Messages text_delta despite a sibling object sharing the leaf name", async () => {
    const mid = Math.floor(KEY.length / 2);
    const stream = `${[
      OPEN_M.trim(),
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: KEY.slice(0, mid) }, x: { text: "Z" } })}`,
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
});

describe("review 6 H4: honest long turns are read to completion", () => {
  it("reads 64 parallel Responses function calls through to completion", async () => {
    const evs = [OPEN_R.trim()];
    let seq = 1;
    for (let i = 0; i < 64; i++) {
      const id = `fc_${i}`;
      const item = {
        type: "function_call",
        id,
        call_id: `call_${i}`,
        name: "exec_command",
        arguments: "",
        status: "in_progress",
      };
      evs.push(
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", sequence_number: seq++, output_index: i, item })}`,
        `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", sequence_number: seq++, item_id: id, output_index: i, delta: '{"cmd":"ls"}' })}`,
        `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", sequence_number: seq++, item_id: id, output_index: i, arguments: '{"cmd":"ls"}' })}`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", sequence_number: seq++, output_index: i, item: { ...item, arguments: '{"cmd":"ls"}', status: "completed" } })}`,
      );
    }
    evs.push(CLOSE_R.trim());
    const { call } = mkCall("responses", openai);
    const res = await relay(
      call,
      unkind({ status: 200, headers: {}, bytes: text(`${evs.join("\n\n")}\n\n`) }).response,
    );
    expect((await drain(res)).ended).toBe("close");
  });
});

describe("review 6 H5 & H6: data-less events and retainedBound accuracy", () => {
  it("does not record model-response for an event with no data lines", async () => {
    const { call, outcomes } = mkCall("messages", anthropic);
    const res = await relay(
      call,
      unkind({ status: 200, headers: {}, bytes: text(`${OPEN_M}event: content_block_delta\n\n`) })
        .response,
    );
    await drain(res);
    expect(outcomes).toEqual(["refusal"]);
  });
});
