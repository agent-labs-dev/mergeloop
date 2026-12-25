// Named tests for review 8's two handler survivors (Section D, M-HA17 and M-HA20): each pins the
// one behaviour the mutant changes.
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { Bodies } from "../src/bodies.ts";
import { type Credential, UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy } from "../src/handler.ts";
import { type Access, CAPS, memoryRecord, mintToken } from "../src/job.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { text } from "./upstream.ts";

const shapes = shapesJson as unknown as Shapes;
const TOKEN = mintToken();
const MODEL = "claude-opus-5-5";
const cred: Credential = { kind: "apiKey", key: Redacted.make("sk-ant-api03-PLANTED0named8h") };
const ACCESS: Access = {
  token: TOKEN,
  running: true,
  deadline: T0 + 60_000,
  provider: "anthropic",
  model: MODEL,
};

const request = () => {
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
  });
};

const proxyOf = (
  record: ModelProxy["record"],
  fetch: ModelProxy["fetch"],
  clock: TestClock,
): ModelProxy => ({
  job: "job-a",
  record,
  credential: async () => cred,
  shapes,
  upstreams: UPSTREAMS,
  bodies: new Bodies(undefined, undefined, clock.now),
  waitUntil: () => {},
  clock,
  fetch,
});

describe("review 8, named handler survivors (M-HA17, M-HA20)", () => {
  it("a cut that fails on the provider-not-reached path, and on its first ask in the release, is asked again there: nothing stays in flight (M-HA17)", async () => {
    const clock = new TestClock();
    const { record, memory } = memoryRecord(ACCESS, CAPS);
    let cuts = 0;
    const res = await handle(
      proxyOf(
        {
          ...record,
          // Both of the path's asks fail, and the release's first: the release's second is taken.
          cut: async (id) => {
            if (++cuts <= 3) throw new Error("the record did not answer");
            return record.cut(id);
          },
        },
        async () => {
          throw new Error("connection refused");
        },
        clock,
      ),
      request(),
    );
    expect([res.status, cuts, memory.refusals, memory.inFlight.size]).toEqual([502, 4, 1, 0]);
  });

  it("a deadline coming inside the record's cut of a broken stream leaves a pre-output refusal a refusal (M-HA20)", async () => {
    // `end()` hears no deadline once the call's end write has begun (`stop`): else the deadline,
    // coming while the cut is asked, would say the job ended the call, and the provider's broken
    // stream, before any output, would be told as neither.
    const clock = new TestClock(false);
    const { record, memory } = memoryRecord(ACCESS, CAPS);
    const start = {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: MODEL,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 1 },
      },
    };
    let sent = false;
    const res = await handle(
      proxyOf(
        {
          ...record,
          cut: async (id) => {
            clock.advance(61_000);
            return record.cut(id);
          },
        },
        async () =>
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(c) {
                  if (sent) return c.error(new Error("connection reset"));
                  sent = true;
                  c.enqueue(text(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`));
                },
              },
              { highWaterMark: 0 },
            ),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
        clock,
      ),
      request(),
    );
    const reader = res.body?.getReader();
    for (;;) {
      const r = await reader?.read().catch(() => undefined);
      if (r === undefined || r.done) break;
    }
    expect([res.status, memory.refusals, memory.inFlight.size]).toEqual([200, 1, 0]);
  });
});
