// Review 9's K1 and K2, from its drop-in file. Its K4 and K6 cases are in `notCaught.test.ts`: the
// reduced design relays both.
import * as Redacted from "effect/Redacted";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { describe, expect, it } from "vitest";
import { Bodies } from "../src/bodies.ts";
import { type Credential, type Grant, UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy } from "../src/handler.ts";
import { CAPS, memoryRecord, mintToken } from "../src/job.ts";
import { type Call, type Ledger, relay } from "../src/relay.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { drain, text } from "./upstream.ts";

const KEY = "sk-ant-api03-Q7vX2mN9pL4kR8tY6wE1zA5sD3fG0hJ";
const TOKEN = mintToken();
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

describe("review 9 K2: Held.release() must not cut and charge a provider 500 when settle(0) fails twice and CLI hangs up", () => {
  it("never calls record.cut() or charges spend on a 500 error after settle(0) fails twice", async () => {
    const clock = new TestClock();
    const shapes = shapesJson as unknown as Shapes;
    const MODEL = "claude-opus-5-5";
    const cred: Credential = { kind: "apiKey", key: Redacted.make(KEY) };
    const { record, memory } = memoryRecord(
      { token: TOKEN, running: true, deadline: T0 + 60_000, provider: "anthropic", model: MODEL },
      CAPS,
    );
    const leaving = new AbortController();
    let settles = 0;
    let cuts = 0;
    const proxy: ModelProxy = {
      job: "job-k2",
      record: {
        ...record,
        settle: async () => {
          if (++settles === 2) leaving.abort();
          throw new Error("DO settle down");
        },
        cut: async (id) => {
          cuts++;
          return record.cut(id);
        },
      },
      credential: async () => cred,
      shapes,
      upstreams: UPSTREAMS,
      bodies: new Bodies(undefined, undefined, clock.now),
      waitUntil: () => {},
      clock,
      fetch: async () => new Response('{"type":"error"}', { status: 500 }),
    };
    const bytes = text(
      JSON.stringify({
        model: MODEL,
        max_tokens: 1024,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
      }),
    );
    const req = new Request("http://proxy/anthropic/v1/messages?beta=true", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": String(bytes.length),
        "x-api-key": TOKEN,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "claude-code-20250219",
        accept: "application/json",
        "x-app": "cli",
      },
      body: bytes,
      signal: leaving.signal,
    });
    await handle(proxy, req);
    expect([cuts, memory.spent]).toEqual([0, 0]);
  });
});
