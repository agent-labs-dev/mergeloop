import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { Bodies, ISOLATE_BODIES, JOB_BODIES } from "../src/bodies.ts";
import { type Credential, UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy } from "../src/handler.ts";
import { type Access, CAPS, memoryRecord, mintToken } from "../src/job.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { text, until } from "./upstream.ts";

const shapes = shapesJson as unknown as Shapes;
const TOKEN = mintToken();
const MODEL = "claude-opus-5-5";
const cred: Credential = {
  kind: "apiKey",
  key: Redacted.make("sk-ant-api03-Q7vX2mN9pL4kR8tY6wE1zA5sD3fG0hJ"),
};

const claudeReq = (signal?: AbortSignal, extraHeaders: Record<string, string> = {}) => {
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
      ...extraHeaders,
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

describe("review 5 G4: hang-up while reading slow non-2xx error body", () => {
  it("aborts upstream and frees Bodies/inFlight when the CLI hangs up during readUpTo", async () => {
    const clock = new TestClock(false);
    const bodies = new Bodies(ISOLATE_BODIES, JOB_BODIES, clock.now);
    const { record, memory } = memoryRecord(opusAccess(), CAPS);
    const leaving = new AbortController();
    let upstreamAborted = false;
    let unblock!: () => void;
    const proxy: ModelProxy = {
      job: "job-a",
      record,
      credential: async () => cred,
      shapes,
      upstreams: UPSTREAMS,
      bodies,
      waitUntil: () => {},
      clock,
      fetch: async (_url, init) => {
        init.signal?.addEventListener("abort", () => {
          upstreamAborted = true;
        });
        const slowErr = new ReadableStream<Uint8Array>({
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
        });
        return new Response(slowErr, {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      },
    };
    const pending = handle(proxy, claudeReq(leaving.signal));
    await until(() => unblock !== undefined);
    leaving.abort();
    for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
    const snapshot = {
      upstreamAborted,
      bodiesUsed: bodies.used,
      inFlight: memory.inFlight.size,
    };
    unblock();
    await pending;
    expect(snapshot).toEqual({ upstreamAborted: true, bodiesUsed: 0, inFlight: 0 });
  });
});

describe("review 5 G5: hang-up before/during access or credential still records refusal/events", () => {
  it("records no refusal when the CLI hangs up before or during credential() returning null", async () => {
    const clock = new TestClock(false);
    const bodies = new Bodies(ISOLATE_BODIES, JOB_BODIES, clock.now);
    const { record, memory } = memoryRecord(opusAccess(), CAPS);
    const leaving = new AbortController();
    const proxy: ModelProxy = {
      job: "job-a",
      record,
      credential: async () => {
        leaving.abort();
        return null;
      },
      shapes,
      upstreams: UPSTREAMS,
      bodies,
      waitUntil: () => {},
      clock,
      fetch: async () => new Response("{}", { status: 500 }),
    };
    await handle(proxy, claudeReq(leaving.signal));
    expect(memory.refusals).toBe(0);
  });

  it("records no proxy-refused event when the CLI has already hung up before access", async () => {
    const clock = new TestClock(false);
    const bodies = new Bodies(ISOLATE_BODIES, JOB_BODIES, clock.now);
    const { record, memory } = memoryRecord(opusAccess(), CAPS);
    const leaving = new AbortController();
    leaving.abort();
    const proxy: ModelProxy = {
      job: "job-a",
      record,
      credential: async () => cred,
      shapes,
      upstreams: UPSTREAMS,
      bodies,
      waitUntil: () => {},
      clock,
      fetch: async () => new Response("{}", { status: 500 }),
    };
    await handle(proxy, claudeReq(leaving.signal, { "x-bogus": "1" }));
    expect(memory.events).toEqual([]);
  });
});
