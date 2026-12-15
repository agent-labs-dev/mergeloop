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
    // Changed from review 7 (review 8, J9b): every ask of the cut is held until the test fails it,
    // so nothing rests on elapsed time; the end policy asks a cut more than once, so each fails.
    const rejects: Array<(e: Error) => void> = [];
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
            rejects.push(reject);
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
    const turns = async (n: number) => {
      for (let i = 0; i < n; i++) await Promise.resolve();
    };
    const res = await handle(proxy, claudeReq());
    if (res.body === null) throw new Error("no body");
    const reader = res.body.getReader();
    const chunks: Array<Uint8Array> = [];
    const stopped = () => {
      const all = new Uint8Array(chunks.reduce((a, b) => a + b.length, 0));
      let at = 0;
      for (const c of chunks) {
        all.set(c, at);
        at += c.length;
      }
      return parseSse(all).some((e) => e.event === "message_stop");
    };
    // What the CLI reads before the usage; then a read pending on the usage's settle.
    const first = await reader.read();
    if (!first.done) chunks.push(first.value);
    let settled = false;
    const next = reader.read().then(
      (r) => {
        if (!r.done) chunks.push(r.value);
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    // The deadline's cut is asked, and the CLI's read waits on it across turns.
    for (let i = 0; i < 1_000 && rejects.length === 0; i++) await Promise.resolve();
    expect(rejects.length).toBe(1);
    await turns(100);
    expect([settled, stopped()]).toEqual([false, false]);
    // Then the cut fails, every time it is asked.
    let failed = 0;
    for (let i = 0; i < 1_000 && !settled; i++) {
      while (failed < rejects.length) rejects[failed++]?.(new Error("DO write failed"));
      await Promise.resolve();
    }
    await next;
    expect([settled, failed > 1, stopped(), memory.inFlight.size]).toEqual([true, true, false, 1]);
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
