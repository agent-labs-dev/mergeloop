import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { Bodies, ISOLATE_BODIES, JOB_BODIES } from "../src/bodies.ts";
import { type Credential, UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy } from "../src/handler.ts";
import { type Access, CAPS, memoryRecord, mintToken } from "../src/job.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { capture, drain, text, until } from "./upstream.ts";

const shapes = shapesJson as unknown as Shapes;
const TOKEN = mintToken();
const MODEL = "claude-opus-5-5";
const cred: Credential = {
  kind: "apiKey",
  key: Redacted.make("sk-ant-api03-Q7vX2mN9pL4kR8tY6wE1zA5sD3fG0hJ"),
};

const claudeReq = (signal?: AbortSignal) => {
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
  return new Request("http://proxy/anthropic/v1/messages?beta=true", {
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
    signal,
  });
};

const opusAccess = (): Access => ({
  token: TOKEN,
  running: true,
  deadline: T0 + 60_000,
  provider: "anthropic",
  model: MODEL,
});

const CHUNK1 = text(
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","usage":{"input_tokens":10,"output_tokens":1}}}\n\n' +
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
);

describe("review 6 H7: settle failure falls back to cut instead of leaking inFlight", () => {
  it("calls record.cut and clears inFlight when record.settle rejects during relay", async () => {
    const streamed = await capture("messages", { text: "Done." }, MODEL);
    const clock = new TestClock(true);
    const bodies = new Bodies(ISOLATE_BODIES, JOB_BODIES, clock.now);
    const { record, memory } = memoryRecord(opusAccess(), CAPS);
    let cutCalls = 0;
    const proxy: ModelProxy = {
      job: "job-a",
      record: {
        ...record,
        settle: async () => {
          throw new Error("transient settle error");
        },
        cut: async (id) => {
          cutCalls++;
          return record.cut(id);
        },
      },
      credential: async () => cred,
      shapes,
      upstreams: UPSTREAMS,
      bodies,
      waitUntil: () => {},
      clock,
      fetch: async () =>
        new Response(streamed.bytes, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    };
    const res = await handle(proxy, claudeReq());
    const drained = await drain(res);
    expect([drained.ended, cutCalls, memory.inFlight.size]).toEqual(["error", 1, 0]);
  });
});

describe("review 6 H8: post-handoff unread or stalled response releases inFlight at deadline", () => {
  it("cuts the reservation when the job deadline passes on an unread 200 response", async () => {
    const clock = new TestClock(false);
    const bodies = new Bodies(ISOLATE_BODIES, JOB_BODIES, clock.now);
    const { record, memory } = memoryRecord(opusAccess(), CAPS);
    let pulls = 0;
    const proxy: ModelProxy = {
      job: "job-a",
      record,
      credential: async () => cred,
      shapes,
      upstreams: UPSTREAMS,
      bodies,
      waitUntil: () => {},
      clock,
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              if (++pulls === 1) c.enqueue(CHUNK1);
              else return new Promise<void>(() => {});
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    };
    await handle(proxy, claudeReq());
    await new Promise((r) => setImmediate(r));
    clock.advance(120_000);
    await new Promise((r) => setImmediate(r));
    expect([memory.inFlight.size, clock.polls()]).toEqual([0, 0]);
  });
});

describe("review 6 H9: hang-up during slow non-2xx records no outcome after handle returns", () => {
  it("records no trailing outcome when a slow 400 body closes after hang-up", async () => {
    const clock = new TestClock(false);
    const bodies = new Bodies(ISOLATE_BODIES, JOB_BODIES, clock.now);
    const { record, memory } = memoryRecord(opusAccess(), CAPS);
    const leaving = new AbortController();
    const answered: Array<string> = [];
    let unblock!: () => void;
    const proxy: ModelProxy = {
      job: "job-a",
      record: {
        ...record,
        answered: async (o) => {
          answered.push(o);
          return record.answered(o);
        },
      },
      credential: async () => cred,
      shapes,
      upstreams: UPSTREAMS,
      bodies,
      waitUntil: () => {},
      clock,
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              return new Promise<void>((resolve) => {
                unblock = () => {
                  // Its stream may have been cancelled by then, as a call's abort cancels it.
                  try {
                    c.enqueue(text("{}"));
                    c.close();
                  } catch {}
                  resolve();
                };
              });
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
    };
    const pending = handle(proxy, claudeReq(leaving.signal));
    await until(() => unblock !== undefined);
    leaving.abort();
    await pending;
    unblock();
    await new Promise((r) => setTimeout(r, 20));
    expect([answered, memory.inFlight.size]).toEqual([[], 0]);
  });
});
