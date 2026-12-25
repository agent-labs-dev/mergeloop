// Run by handlerMemory.test.ts in a fresh process with --expose-gc: the buffers held by a
// request waiting for admission, after its upload has been consumed and garbage collected.
import * as Redacted from "effect/Redacted";
import { Bodies } from "../../src/bodies.ts";
import { UPSTREAMS } from "../../src/grant.ts";
import { handle } from "../../src/handler.ts";
import { memoryRecord } from "../../src/job.ts";
import type { Shapes } from "../../src/shape.ts";
import shapesJson from "../../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "../clock.ts";

const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) throw new Error("run with --expose-gc");
const collect = async () => {
  for (let i = 0; i < 4; i++) {
    gc();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};
const clock = new TestClock(false);
const model = "claude-opus-5-5";
const token = "job_memory_review";
const { record } = memoryRecord({
  token,
  running: true,
  deadline: T0 + 60_000,
  provider: "anthropic",
  model,
});
// Make the upload only when pulled, so this harness keeps neither its bytes nor its string.
const makeBytes = () =>
  new TextEncoder().encode(
    JSON.stringify({
      model,
      max_tokens: 1024,
      stream: true,
      messages: [{ role: "user", content: "x".repeat(7 * 1024 * 1024) }],
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
    }),
  );
const length = makeBytes().length;
let read = false;
const request = new Request("http://proxy/anthropic/v1/messages?beta=true", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "content-length": String(length),
    "x-api-key": token,
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "claude-code-20250219",
    accept: "application/json",
    "x-app": "cli",
  },
  body: new ReadableStream<Uint8Array>(
    {
      pull(c) {
        if (read) c.close();
        else {
          read = true;
          c.enqueue(makeBytes());
        }
      },
    },
    { highWaterMark: 0 },
  ),
  duplex: "half",
} as RequestInit);
const bodies = new Bodies(undefined, undefined, clock.now);
await collect();
const before = process.memoryUsage().arrayBuffers;
const task = handle(
  {
    job: "memory-review",
    record: {
      ...record,
      admit: async () => ({ _tag: "Wait", cap: "in-flight", ticket: 1 }),
    },
    credential: async () => ({ kind: "apiKey", key: Redacted.make("sk-ant-memory-review") }),
    shapes: shapesJson as unknown as Shapes,
    upstreams: UPSTREAMS,
    bodies,
    waitUntil: () => {},
    clock,
    fetch: async () => new Response("{}", { status: 500 }),
  },
  request,
);
for (let i = 0; i < 1_000 && clock.sleeps === 0; i++)
  await new Promise<void>((resolve) => setImmediate(resolve));
await collect();
const retained = process.memoryUsage().arrayBuffers - before;
console.log(JSON.stringify({ sleeps: clock.sleeps, counted: bodies.used, retained, length }));
clock.advance(60_000);
await task;
