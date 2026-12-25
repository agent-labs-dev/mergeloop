// Measure retained request memory while a capped call awaits a record write, in a fresh process.
import * as Redacted from "effect/Redacted";
import { Bodies } from "../../src/bodies.ts";
import { UPSTREAMS } from "../../src/grant.ts";
import { handle } from "../../src/handler.ts";
import { type JobRecord, memoryRecord } from "../../src/job.ts";
import type { Shapes } from "../../src/shape.ts";
import shapesJson from "../../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "../clock.ts";

const STAGES = ["cap recording", "ticket withdrawal"] as const;
type Stage = (typeof STAGES)[number];
const stage = process.argv[2] as Stage;
if (!STAGES.includes(stage)) throw new Error(`no stage ${stage}`);

const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) throw new Error("run with --expose-gc");
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const collect = async () => {
  for (let i = 0; i < 4; i++) {
    gc();
    await turn();
  }
};
const used = () => {
  const m = process.memoryUsage();
  return m.arrayBuffers + m.heapUsed;
};

const clock = new TestClock(false);
const model = "claude-opus-5-5";
const token = "job_memory_stages";
const job = "memory-stages";
const memory = memoryRecord({
  token,
  running: true,
  deadline: T0 + 60_000,
  provider: "anthropic",
  model,
});
// The upload is made only when pulled, so this harness keeps neither its bytes nor its string.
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

// Where the call is held: a promise that settles only once measured, and a flag that it is there.
let waiting = false;
let let_go: () => void = () => {};
const held = <T>(value: T): Promise<T> => {
  waiting = true;
  return new Promise<T>((resolve) => {
    let_go = () => resolve(value);
  });
};

const bodies = new Bodies(undefined, undefined, clock.now);
const record: JobRecord = {
  ...memory.record,
  admit: async () =>
    stage === "cap recording"
      ? { _tag: "Capped", cap: "requests" }
      : { _tag: "Wait", cap: "in-flight", ticket: 1 },
  event: async (e) => (stage === "cap recording" ? held(undefined) : memory.record.event(e)),
  withdraw: async (ticket) =>
    stage === "ticket withdrawal" ? held(undefined) : memory.record.withdraw(ticket),
};

await collect();
const start = used();
const task = handle(
  {
    job,
    record,
    credential: async () => {
      const key = { kind: "apiKey", key: Redacted.make("sk-ant-memory-stages") } as const;
      return key;
    },
    shapes: shapesJson as unknown as Shapes,
    upstreams: UPSTREAMS,
    bodies,
    waitUntil: () => {},
    clock,
    waitMs: 0,
    fetch: async () => {
      throw new Error("a capped call must not be forwarded");
    },
  },
  request,
);
for (let i = 0; i < 1_000 && !waiting; i++) await turn();
await collect();
const retained = used() - start;
console.log(JSON.stringify({ stage, waiting, counted: bodies.used, retained, length }));
let_go();
const response = await task;
if (response.status !== 400) throw new Error(`unexpected status ${response.status}`);
