// Review 9's K1, from its drop-in file (its K2 is added with the handler). Its K4 and K6 cases are in `notCaught.test.ts`: the
// reduced design relays both.
import * as Redacted from "effect/Redacted";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { describe, expect, it } from "vitest";
import type { Grant } from "../src/grant.ts";
import { type Call, type Ledger, relay } from "../src/relay.ts";
import { drain, text } from "./upstream.ts";

const KEY = "sk-ant-api03-Q7vX2mN9pL4kR8tY6wE1zA5sD3fG0hJ";
const TOKEN = "job_cmV2aWV3LW5pbmUtcmVwcm8tdG9rZW4tZm9yLXRlc3RzLTA";
const mid = Math.floor(KEY.length / 2);
const P1 = KEY.slice(0, mid);
const P2 = KEY.slice(mid);
const uEsc = (s: string) =>
  [...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
const ev = (o: Record<string, unknown>) =>
  `event: ${o.type as string}\ndata: ${JSON.stringify(o)}\n\n`;

const parseSse = (bytes: Uint8Array) => {
  const events: Array<EventSourceMessage> = [];
  createParser({ onEvent: (e) => events.push(e) }).feed(new TextDecoder().decode(bytes));
  return events;
};

const mkCall = (api: "messages" | "responses"): Call => ({
  api,
  grant: {
    provider: api === "messages" ? "anthropic" : "openai",
    model: api === "messages" ? "claude-opus-5-5" : "gpt-6.1-sol",
    credential: { kind: "apiKey", key: Redacted.make(KEY) },
  } as Grant,
  token: TOKEN,
  ledger: { settle: async () => {}, cut: async () => {}, answered: async () => {} } as Ledger,
  abort: () => {},
  endedByJob: () => false,
  writes: "none",
});

const R_OPEN = {
  type: "response.created",
  sequence_number: 0,
  response: { id: "r1", object: "response", status: "in_progress" },
};
const R_DONE = {
  type: "response.completed",
  sequence_number: 99,
  response: {
    id: "r1",
    object: "response",
    status: "completed",
    usage: { input_tokens: 10, output_tokens: 5 },
  },
};

describe("review 9 K1: canonical .done / output_item.done / message_start / mcp_approval_request bypasses", () => {
  it("cuts a secret split across two output_text parts in response.output_item.done (Codex reader)", async () => {
    const stream = [
      R_OPEN,
      {
        type: "response.output_item.added",
        sequence_number: 1,
        output_index: 0,
        item: {
          id: "msg_0",
          type: "message",
          role: "assistant",
          status: "in_progress",
          content: [],
        },
      },
      {
        type: "response.output_item.done",
        sequence_number: 2,
        output_index: 0,
        item: {
          id: "msg_0",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [
            { type: "output_text", text: P1 },
            { type: "output_text", text: P2 },
          ],
        },
      },
      R_DONE,
    ];
    const { bytes, ended } = await drain(
      await relay(
        mkCall("responses"),
        new Response(text(stream.map(ev).join("")), { status: 200 }),
      ),
    );
    const assembled = parseSse(bytes)
      .filter((e) => e.event === "response.output_item.done")
      .flatMap(
        (e) =>
          (JSON.parse(e.data) as { item?: { content?: Array<{ text?: string }> } }).item?.content ??
          [],
      )
      .map((c) => c.text ?? "")
      .join("");
    expect([ended, assembled.includes(KEY)]).toEqual(["error", false]);
  });

  it("cuts a \\u-escaped secret in response.output_item.added mcp_approval_request.arguments", async () => {
    const stream = [
      R_OPEN,
      {
        type: "response.output_item.added",
        sequence_number: 1,
        output_index: 0,
        item: {
          id: "mcpr_0",
          type: "mcp_approval_request",
          server_label: "s",
          name: "t",
          arguments: `{"k":"${uEsc(KEY)}"}`,
        },
      },
      {
        type: "response.output_item.done",
        sequence_number: 2,
        output_index: 0,
        item: { id: "mcpr_0", type: "mcp_approval_request", server_label: "s", name: "t" },
      },
      R_DONE,
    ];
    const { bytes, ended } = await drain(
      await relay(
        mkCall("responses"),
        new Response(text(stream.map(ev).join("")), { status: 200 }),
      ),
    );
    const decoded = parseSse(bytes)
      .filter((e) => e.event === "response.output_item.added")
      .map((e) => {
        const a = (JSON.parse(e.data) as { item?: { arguments?: string } }).item?.arguments;
        return a ? ((JSON.parse(a) as { k?: string }).k ?? "") : "";
      })
      .join("");
    expect([ended, decoded.includes(KEY)]).toEqual(["error", false]);
  });
});
