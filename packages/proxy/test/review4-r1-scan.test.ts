import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import type { Grant } from "../src/grant.ts";
import { mintToken } from "../src/job.ts";
import { type Call, type Ledger, relay } from "../src/relay.ts";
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

const messagesStream = (blocks: ReadonlyArray<string>) =>
  text(
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":1}}}',
      ...blocks,
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}',
      'event: message_stop\ndata: {"type":"message_stop"}',
    ].join("\n\n") + "\n\n",
  );

const responsesStream = (blocks: ReadonlyArray<string>) =>
  text(
    [
      'event: response.created\ndata: {"type":"response.created","sequence_number":0,"response":{"id":"resp_1","object":"response","status":"in_progress"}}',
      ...blocks,
      'event: response.completed\ndata: {"type":"response.completed","sequence_number":9,"response":{"id":"resp_1","object":"response","status":"completed","usage":{"input_tokens":10,"output_tokens":5}}}',
    ].join("\n\n") + "\n\n",
  );

const cliDecoded = (bytes: Uint8Array): string => {
  let out = "";
  let partial = "";
  for (const block of str(bytes).split("\n\n")) {
    const data = block
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) continue;
    try {
      const v = JSON.parse(data) as Record<string, unknown>;
      if (typeof v.delta === "string") out += v.delta;
      else if (v.delta && typeof v.delta === "object") {
        const d = v.delta as Record<string, unknown>;
        if (typeof d.text === "string") out += d.text;
        if (typeof d.partial_json === "string") partial += d.partial_json;
      }
    } catch {}
  }
  if (partial) {
    try {
      const parsed = JSON.parse(partial) as Record<string, unknown>;
      for (const val of Object.values(parsed)) if (typeof val === "string") out += val;
    } catch {}
  }
  return out;
};

describe("review 4 F1: SecretScan bypasses", () => {
  const half = 20;

  it("stops a split secret when SSE data has JSON accepted by JSON.parse/serde_json but rejected by strict json.ts", async () => {
    const cases: Record<string, ReadonlyArray<string>> = {
      duplicateKey: [
        `event: content_block_delta\ndata: {"_":0,"_":1,"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${KEY.slice(0, half)}"}}`,
        `event: content_block_delta\ndata: {"_":0,"_":1,"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${KEY.slice(half)}"}}`,
      ],
      safeIntOverflow: [
        `event: content_block_delta\ndata: {"_":9007199254740993,"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${KEY.slice(0, half)}"}}`,
        `event: content_block_delta\ndata: {"_":9007199254740993,"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${KEY.slice(half)}"}}`,
      ],
      loneSurrogate: [
        `event: content_block_delta\ndata: {"_":"\\ud83d","type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${KEY.slice(0, half)}"}}`,
        `event: content_block_delta\ndata: {"_":"\\ud83d","type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${KEY.slice(half)}"}}`,
      ],
    };
    for (const [name, blocks] of Object.entries(cases)) {
      const res = await relay(
        mkCall("messages", anthropic),
        unkind({ status: 200, headers: {}, bytes: messagesStream(blocks) }).response,
      );
      const { bytes, ended } = await drain(res);
      expect([name, ended, cliDecoded(bytes).includes(KEY)]).toEqual([name, "error", false]);
    }
  });

  it("stops a split secret when events carry non-text string fields (Responses obfuscation, ping strings)", async () => {
    const respRes = await relay(
      mkCall("responses", openai),
      unkind({
        status: 200,
        headers: {},
        bytes: responsesStream([
          'event: response.output_item.added\ndata: {"type":"response.output_item.added","sequence_number":1,"output_index":0,"item":{"id":"msg_1","type":"message"}}',
          'event: response.content_part.added\ndata: {"type":"response.content_part.added","sequence_number":1,"item_id":"msg_1","output_index":0,"content_index":0,"part":{"type":"output_text","text":""}}',
          `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":1,"item_id":"msg_1","output_index":0,"content_index":0,"delta":"${KEY.slice(0, half)}","obfuscation":"a"}`,
          `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":2,"item_id":"msg_1","output_index":0,"content_index":0,"delta":"${KEY.slice(half)}","obfuscation":"b"}`,
        ]),
      }).response,
    );
    const r1 = await drain(respRes);
    expect(["obfuscation", r1.ended, cliDecoded(r1.bytes).includes(KEY)]).toEqual([
      "obfuscation",
      "error",
      false,
    ]);

    const manyStrings = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`k${i}`, "v"]));
    const msgRes = await relay(
      mkCall("messages", anthropic),
      unkind({
        status: 200,
        headers: {},
        bytes: messagesStream([
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
          `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${KEY.slice(0, half)}"}}`,
          `event: ping\ndata: ${JSON.stringify({ type: "ping", ...manyStrings })}`,
          `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${KEY.slice(half)}"}}`,
        ]),
      }).response,
    );
    const r2 = await drain(msgRes);
    expect(["pingStrings", r2.ended, cliDecoded(r2.bytes).includes(KEY)]).toEqual([
      "pingStrings",
      "error",
      false,
    ]);
  });

  it("stops unpadded base64url of a secret and \\uXXXX-escaped base64 exceeding 6*len+8", async () => {
    const unpadded = btoa(TOKEN).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const res1 = await relay(
      mkCall("messages", anthropic),
      unkind({
        status: 200,
        headers: {},
        bytes: messagesStream([
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
          `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":${JSON.stringify(unpadded)}}}`,
        ]),
      }).response,
    );
    const r1 = await drain(res1);
    expect(["unpaddedBase64url", r1.ended, cliDecoded(r1.bytes).includes(unpadded)]).toEqual([
      "unpaddedBase64url",
      "error",
      false,
    ]);

    const b64Key = btoa(KEY);
    const uEsc = [...b64Key]
      .map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("");
    const res2 = await relay(
      mkCall("messages", anthropic),
      unkind({
        status: 200,
        headers: {},
        bytes: messagesStream([
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"Bash","input":{}}}',
          `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":${JSON.stringify(`{"k":"${uEsc.slice(0, 300)}`)}}}`,
          `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":${JSON.stringify(`${uEsc.slice(300)}"}`)}}}`,
        ]),
      }).response,
    );
    const r2 = await drain(res2);
    expect(["escapedB64Width", r2.ended, cliDecoded(r2.bytes).includes(b64Key)]).toEqual([
      "escapedB64Width",
      "error",
      false,
    ]);
  });
});
