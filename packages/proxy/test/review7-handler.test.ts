import * as Redacted from "effect/Redacted";
import { createParser, type EventSourceMessage } from "eventsource-parser";
import { describe, expect, it } from "vitest";
import { Bodies, ISOLATE_BODIES, JOB_BODIES } from "../src/bodies.ts";
import { type Credential, UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy, REAL_CLOCK } from "../src/handler.ts";
import { CAPS, memoryRecord, mintToken } from "../src/job.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { capture, text, until } from "./upstream.ts";

const shapes = shapesJson as unknown as Shapes;
const TOKEN = mintToken();
const MODEL = "claude-opus-5-5";
const cred: Credential = {
  kind: "apiKey",
  key: Redacted.make("sk-ant-api03-Q7vX2mN9pL4kR8tY6wE1zA5sD3fG0hJ"),
};

const parseSse = (bytes: Uint8Array) => {
  const events: Array<EventSourceMessage> = [];
  const parser = createParser({ onEvent: (e) => events.push(e) });
  parser.feed(new TextDecoder("utf-8", { ignoreBOM: false }).decode(bytes));
  return events;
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

describe("review 7 I4: end() racing with relay via once() breaks held-usage and non-2xx settlement", () => {
  it("never releases held message_stop when end() cut is still uncommitted or rejects", async () => {
    const streamed = await capture("messages", { text: "Done." }, MODEL);
    const clock = new TestClock(false);
    const bodies = new Bodies(ISOLATE_BODIES, JOB_BODIES, clock.now);
    const { record, memory } = memoryRecord(
      { token: TOKEN, running: true, deadline: T0 + 60_000, provider: "anthropic", model: MODEL },
      CAPS,
    );
    let rejectCut!: (e: Error) => void;
    const proxy: ModelProxy = {
      job: "job-a",
      record: {
        ...record,
        answered: async (o) => {
          if (o === "model-response") clock.advance(120_000);
          return record.answered(o);
        },
        cut: () =>
          new Promise<void>((_, reject) => {
            rejectCut = reject;
            // Changed from review 7: the CLI's stream waits for the record's write, so a write
            // that never settles leaves the read pending; it fails on its own here instead.
            setTimeout(() => reject(new Error("DO write failed")), 20);
          }),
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
    const reader = res.body!.getReader();
    const chunks: Array<Uint8Array> = [];
    let gotStopBeforeCutSettled = false;
    for (;;) {
      const r = await reader.read().catch(() => ({ done: true as const, value: undefined }));
      if (r.done) break;
      chunks.push(r.value);
      const all = new Uint8Array(chunks.reduce((a, b) => a + b.length, 0));
      let at = 0;
      for (const c of chunks) {
        all.set(c, at);
        at += c.length;
      }
      if (parseSse(all).some((e) => e.event === "message_stop")) {
        gotStopBeforeCutSettled = true;
        break;
      }
    }
    rejectCut(new Error("DO write failed"));
    await new Promise((r) => setTimeout(r, 10));
    expect([gotStopBeforeCutSettled, memory.inFlight.size]).toEqual([false, 1]);
  });

  it("does not charge the full reservation when deadline passes during a slow 400 error body", async () => {
    const clock = new TestClock(false);
    const bodies = new Bodies(ISOLATE_BODIES, JOB_BODIES, clock.now);
    const { record, memory } = memoryRecord(
      { token: TOKEN, running: true, deadline: T0 + 60_000, provider: "anthropic", model: MODEL },
      CAPS,
    );
    let started = false;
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
            pull() {
              started = true;
              return new Promise<void>(() => {});
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
    };
    const pending = handle(proxy, claudeReq());
    await until(() => started);
    clock.advance(120_000);
    await pending;
    expect(memory.spent).toBe(0);
  });
});

describe("review 7 I5: expired lease on REAL_CLOCK is not sent to the provider", () => {
  it("refuses before fetch on REAL_CLOCK when lease expires during the last access() read", async () => {
    const now0 = Date.now();
    const bodies = new Bodies(ISOLATE_BODIES, JOB_BODIES, REAL_CLOCK.now);
    const { record } = memoryRecord(
      { token: TOKEN, running: true, deadline: now0 + 60_000, provider: "anthropic", model: MODEL },
      { ...CAPS, callMs: 1 },
    );
    let accessCount = 0;
    let fetchCalls = 0;
    const proxy: ModelProxy = {
      job: "job-a",
      record: {
        ...record,
        access: async () => {
          accessCount++;
          if (accessCount === 2) await new Promise((r) => setTimeout(r, 20));
          return record.access();
        },
      },
      credential: async () => cred,
      shapes,
      upstreams: UPSTREAMS,
      bodies,
      waitUntil: () => {},
      clock: REAL_CLOCK,
      fetch: async () => {
        fetchCalls++;
        return new Response(text('{"type":"error"}'), { status: 500 });
      },
    };
    const res = await handle(proxy, claudeReq());
    expect([res.status, fetchCalls]).toEqual([400, 0]);
  });
});
