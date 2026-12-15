import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { readEvent } from "../src/answerShape.ts";
import type { Grant } from "../src/grant.ts";
import { mintToken } from "../src/job.ts";
import { type Call, type Ledger, relay } from "../src/relay.ts";
import { SecretScan } from "../src/scan.ts";
import { drain, str, text, unkind } from "./upstream.ts";

const KEY = "sk-ant-api03-Q7vX2mN9pL4kR8tY6wE1zA5sD3fG0hJ";
const TOKEN = mintToken();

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

const mkCall = (api: "messages" | "responses", grant: Grant): Call => {
  const ledger: Ledger = {
    settle: async () => {},
    cut: async () => {},
    answered: async () => {},
  };
  return {
    api,
    grant,
    token: TOKEN,
    ledger,
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
};

const uEsc = (s: string) =>
  [...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");

describe("review 5 G1: a bare carriage return ends a line for other readers", () => {
  it("cuts a stream carrying bare CR-delimited events inside a comment line", async () => {
    const smuggled =
      [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","usage":{"input_tokens":10,"output_tokens":1}}}',
        `: \revent: content_block_delta\rdata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${uEsc(KEY)}"}}\r\revent: ping\ndata: {"type":"ping"}`,
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}',
        'event: message_stop\ndata: {"type":"message_stop"}',
      ].join("\n\n") + "\n\n";
    const res = await relay(
      mkCall("messages", anthropic),
      unkind({ status: 200, headers: {}, bytes: text(smuggled) }, { chunk: 4096 }).response,
    );
    const { bytes, ended } = await drain(res);
    let decoded = "";
    for (const line of str(bytes).split(/\r\n|\r|\n/)) {
      if (!line.startsWith("data:")) continue;
      const v = JSON.parse(line.slice(5).replace(/^ /, "")) as { delta?: { text?: string } };
      if (typeof v.delta?.text === "string") decoded += v.delta.text;
    }
    expect([ended, decoded.includes(KEY)]).toEqual(["error", false]);
  });
});

describe("review 5 G2: earlier quotes under the same name do not change how later JSON text reads", () => {
  it("stops an escaped secret in Responses function_call_arguments.delta after prose containing a quote", async () => {
    const stream =
      [
        'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_1","object":"response","status":"in_progress"}}',
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"id":"msg_1","type":"message"}}',
        'event: response.content_part.added\ndata: {"type":"response.content_part.added","sequence_number":1,"item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":""}}',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":1,"item_id":"msg_1","output_index":0,"content_index":0,"delta":"He said \\"hi"}',
        'event: response.content_part.done\ndata: {"type":"response.content_part.done","sequence_number":1,"item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":""}}',
        'event: response.output_item.done\ndata: {"type":"response.output_item.done","sequence_number":1,"output_index":0,"item":{"id":"msg_1","type":"message"}}',
        'event: response.output_item.added\ndata: {"type":"response.output_item.added","sequence_number":2,"output_index":1,"item":{"id":"fc_1","type":"function_call","arguments":""}}',
        `event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","sequence_number":2,"item_id":"fc_1","output_index":1,"delta":${JSON.stringify(`{"cmd":"${uEsc(KEY)}"}`)}}`,
        'event: response.completed\ndata: {"type":"response.completed","sequence_number":3,"response":{"id":"resp_1","object":"response","status":"completed","usage":{"input_tokens":10,"output_tokens":5}}}',
      ].join("\n\n") + "\n\n";
    const res = await relay(
      mkCall("responses", openai),
      unkind({ status: 200, headers: {}, bytes: text(stream) }, { chunk: 4096 }).response,
    );
    const { bytes, ended } = await drain(res);
    let args = "";
    for (const block of str(bytes).split("\n\n")) {
      const data = block
        .split("\n")
        .find((l) => l.startsWith("data:"))
        ?.slice(6);
      if (!data) continue;
      const v = JSON.parse(data) as { type?: string; delta?: string };
      if (v.type === "response.function_call_arguments.delta" && typeof v.delta === "string")
        args += v.delta;
    }
    const decoded = args ? ((JSON.parse(args) as { cmd?: string }).cmd ?? "") : "";
    expect([ended, decoded.includes(KEY)]).toEqual(["error", false]);
  });

  it("stops an escaped secret in Messages input_json_delta after a ping carrying partial_json quote", async () => {
    const stream =
      [
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","usage":{"input_tokens":10,"output_tokens":1}}}',
        'event: ping\ndata: {"type":"ping","partial_json":"\\""}',
        `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":${JSON.stringify(`{"cmd":"${uEsc(KEY)}"}`)}}}`,
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":5}}',
        'event: message_stop\ndata: {"type":"message_stop"}',
      ].join("\n\n") + "\n\n";
    const res = await relay(
      mkCall("messages", anthropic),
      unkind({ status: 200, headers: {}, bytes: text(stream) }, { chunk: 4096 }).response,
    );
    const { bytes, ended } = await drain(res);
    let pj = "";
    for (const block of str(bytes).split("\n\n")) {
      const data = block
        .split("\n")
        .find((l) => l.startsWith("data:"))
        ?.slice(6);
      if (!data) continue;
      const v = JSON.parse(data) as { delta?: { partial_json?: string } };
      if (typeof v.delta?.partial_json === "string") pj += v.delta.partial_json;
    }
    const decoded = pj ? ((JSON.parse(pj) as { cmd?: string }).cmd ?? "") : "";
    expect([ended, decoded.includes(KEY)]).toEqual(["error", false]);
  });
});

describe("review 5 G3: what the scan keeps of property names is bounded", () => {
  it("stops before retaining >1 MiB of property-name keys across events", () => {
    const scan = new SecretScan([KEY, TOKEN]);
    const big = "k".repeat(200_000);
    let stopped = false;
    for (let i = 0; i < 64; i++) {
      const data = `{"type":"ping","${big}${i}":"a"}`;
      // Review 7: the scan reads what the table read; a name the table does not list is cut there.
      const read = readEvent("messages", "ping", JSON.parse(data));
      if (read === undefined || scan.holds(`event: ping\ndata: ${data}\n\n`, read)) {
        stopped = true;
        break;
      }
    }
    expect(stopped).toBe(true);
  });
});
