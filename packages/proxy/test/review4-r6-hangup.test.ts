import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { Bodies, ISOLATE_BODIES, JOB_BODIES } from "../src/bodies.ts";
import { type Credential, UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy } from "../src/handler.ts";
import { type Access, CAPS, memoryRecord, mintToken } from "../src/job.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { capture, text, unkind, until } from "./upstream.ts";

const shapes = shapesJson as Shapes;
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

describe("review 4 F2: hang-up during sleep, admit, access, or upstream fetch", () => {
  it("never forwards to upstream when the CLI hangs up during admission sleep and a slot opens", async () => {
    const cap = await capture("messages", { text: "Done." }, MODEL);
    const clock = new TestClock(false);
    const bodies = new Bodies(ISOLATE_BODIES, JOB_BODIES, clock.now);
    const { record, memory } = memoryRecord(opusAccess(), { ...CAPS, inFlight: 1, waitMs: 10_000 });
    let fetchCalls = 0;
    const proxy: ModelProxy = {
      job: "job-a",
      record,
      credential: async () => cred,
      shapes,
      upstreams: UPSTREAMS,
      bodies,
      waitUntil: () => {},
      clock,
      waitStepsMs: [100, 100],
      fetch: async () => {
        fetchCalls++;
        if (fetchCalls === 1) {
          return new Response(new ReadableStream({}), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        return unkind(cap).response;
      },
    };
    const first = await handle(proxy, claudeReq());
    const leaving = new AbortController();
    const second = handle(proxy, claudeReq(leaving.signal));
    await until(() => clock.sleeps === 1);
    await first.body?.cancel();
    leaving.abort();
    const res = await second;
    await res.body?.cancel();
    expect(fetchCalls).toBe(1);
    expect(memory.requests).toBe(1);
  });

  it("never records a proxy-cap event when the CLI hangs up during admission sleep and spend cap is hit", async () => {
    const clock = new TestClock(false);
    const bodies = new Bodies(ISOLATE_BODIES, JOB_BODIES, clock.now);
    const { record, memory } = memoryRecord(opusAccess(), {
      ...CAPS,
      inFlight: 1,
      waitMs: 10_000,
      usd: 5,
    });
    const proxy: ModelProxy = {
      job: "job-a",
      record,
      credential: async () => cred,
      shapes,
      upstreams: UPSTREAMS,
      bodies,
      waitUntil: () => {},
      clock,
      waitStepsMs: [100, 100],
      fetch: async () =>
        new Response(new ReadableStream({}), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    };
    const first = await handle(proxy, claudeReq());
    const leaving = new AbortController();
    const second = handle(proxy, claudeReq(leaving.signal));
    await until(() => clock.sleeps === 1);
    memory.spent = 5;
    leaving.abort();
    await second;
    await first.body?.cancel();
    expect(memory.events).toEqual([]);
  });

  it("aborts the upstream fetch signal when the CLI hangs up while waiting for provider headers", async () => {
    const clock = new TestClock(false);
    const bodies = new Bodies(ISOLATE_BODIES, JOB_BODIES, clock.now);
    const { record } = memoryRecord(opusAccess(), CAPS);
    let upstreamSignal: AbortSignal | undefined;
    let resolveFetch!: (r: Response) => void;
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
        upstreamSignal = init.signal ?? undefined;
        return new Promise<Response>((r) => {
          resolveFetch = r;
        });
      },
    };
    const leaving = new AbortController();
    const pending = handle(proxy, claudeReq(leaving.signal));
    await until(() => upstreamSignal !== undefined);
    leaving.abort();
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const aborted = upstreamSignal?.aborted;
    resolveFetch(new Response("{}", { status: 500 }));
    await pending;
    expect(aborted).toBe(true);
  });
});
