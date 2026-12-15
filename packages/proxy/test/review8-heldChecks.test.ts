// Named tests for the handler's mutants of review 8's fixes: each pins one check of `Held`, or one
// end write's keeping, that no generated run tells apart.
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { Bodies } from "../src/bodies.ts";
import { type Credential, UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy, POLL_MS } from "../src/handler.ts";
import { type Access, CAPS, memoryRecord, mintToken } from "../src/job.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { capture, text } from "./upstream.ts";

const shapes = shapesJson as unknown as Shapes;
const TOKEN = mintToken();
const MODEL = "claude-opus-5-5";
const cred: Credential = { kind: "apiKey", key: Redacted.make("sk-ant-api03-PLANTED0checks8") };
const ACCESS: Access = {
  token: TOKEN,
  running: true,
  deadline: T0 + 60_000,
  provider: "anthropic",
  model: MODEL,
};
const GONE = "the request was given up before it was sent";

const request = (signal?: AbortSignal, extra: Record<string, string> = {}) => {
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
      ...extra,
    },
    body: bytes,
    signal,
  });
};

const proxyOf = (
  record: ModelProxy["record"],
  fetch: ModelProxy["fetch"],
  clock: TestClock,
  waitUntil: ModelProxy["waitUntil"] = () => {},
): ModelProxy => ({
  job: "job-a",
  record,
  credential: async () => cred,
  shapes,
  upstreams: UPSTREAMS,
  bodies: new Bodies(undefined, undefined, clock.now),
  waitUntil,
  clock,
  fetch,
});

const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};
const said = async (res: Response) =>
  ((await res.json()) as { error: { message: string } }).error.message;

describe("review 8: each check of the scope, and each end write kept", () => {
  it("a record that takes no cut of a call not reached: the CLI still gets its 502, the refusal is recorded, the call is left to its lease", async () => {
    const { record, memory } = memoryRecord(ACCESS, CAPS);
    let cuts = 0;
    const res = await handle(
      proxyOf(
        {
          ...record,
          cut: async () => {
            cuts++;
            throw new Error("the record did not answer");
          },
        },
        async () => {
          throw new Error("connection refused");
        },
        new TestClock(),
      ),
      request(),
    );
    // Asked twice on the path and twice on the way out: never thrown out of `handle`.
    expect([res.status, cuts, memory.refusals, memory.inFlight.size]).toEqual([502, 4, 1, 1]);
  });

  it("the deadline's cut of an answer the CLI has is kept past the response with its second ask", async () => {
    const streamed = await capture("messages", { text: "Done." }, MODEL);
    const clock = new TestClock(false);
    const { record, memory } = memoryRecord(ACCESS, CAPS);
    const kept: Array<Promise<unknown>> = [];
    let cuts = 0;
    const res = await handle(
      proxyOf(
        {
          ...record,
          cut: async (id) => {
            if (++cuts === 1) throw new Error("the record did not answer");
            await turns(20);
            return record.cut(id);
          },
        },
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(streamed.bytes.slice(0, 40));
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
        clock,
        (p) => {
          kept.push(p);
        },
      ),
      request(),
    );
    expect(res.status).toBe(200);
    // The CLI reads nothing more: only the deadline ends the call.
    const before = kept.length;
    clock.advance(61_000);
    const keeping = kept.slice(before);
    await Promise.allSettled(keeping);
    // What the platform keeps covers the second ask: once it has settled, the cut is in.
    expect([cuts, memory.inFlight.size]).toEqual([2, 0]);
    await res.body?.cancel();
  });

  it("a CLI gone while a call is being sent is not polled for its job's end", async () => {
    const clock = new TestClock(false);
    const { record, memory } = memoryRecord(ACCESS, CAPS);
    let asks = 0;
    let fail: (() => void) | undefined;
    const leaving = new AbortController();
    const pending = handle(
      proxyOf(
        {
          ...record,
          ended: async () => {
            asks++;
            return record.ended();
          },
        },
        // A provider that does not hear the abort: the call stays in flight.
        () =>
          new Promise<Response>((_, reject) => {
            fail = () => reject(new Error("connection reset"));
          }),
        clock,
      ),
      request(leaving.signal),
    );
    for (let i = 0; i < 1_000 && fail === undefined; i++) await Promise.resolve();
    // While the CLI is there, its job is polled.
    clock.advance(POLL_MS);
    await turns(5);
    expect(asks).toBe(1);
    leaving.abort();
    clock.advance(3 * POLL_MS);
    await turns(5);
    expect(asks).toBe(1);
    fail?.();
    const res = await pending;
    expect([await said(res), memory.inFlight.size, clock.polls()]).toEqual([GONE, 0, 0]);
  });

  it("a CLI gone while a refusal is recorded is answered as gone", async () => {
    const { record, memory } = memoryRecord(ACCESS, CAPS);
    const leaving = new AbortController();
    const res = await handle(
      proxyOf(
        {
          ...record,
          event: async (e) => {
            leaving.abort();
            return record.event(e);
          },
        },
        async () => new Response(null, { status: 204 }),
        new TestClock(),
      ),
      request(leaving.signal, { "x-unrecorded": "1" }),
    );
    expect([await said(res), memory.events.length]).toEqual([GONE, 1]);
  });

  it("a CLI gone while the record answers that the job has ended is answered as gone", async () => {
    const { record, memory } = memoryRecord(ACCESS, CAPS);
    const leaving = new AbortController();
    const res = await handle(
      proxyOf(
        {
          ...record,
          admit: async () => {
            leaving.abort();
            return { _tag: "Ended" };
          },
        },
        async () => new Response(null, { status: 204 }),
        new TestClock(),
      ),
      request(leaving.signal),
    );
    expect([await said(res), memory.inFlight.size]).toEqual([GONE, 0]);
  });
});
