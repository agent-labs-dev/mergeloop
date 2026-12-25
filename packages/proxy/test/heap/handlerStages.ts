// Run by `sweeps/handlerMemory.test.ts` in a fresh process with --expose-gc, one stage per run (its
// one argument): what a call retains of its request while it waits there, against what `Bodies`
// counts for it. Retained is ArrayBuffers and the V8 heap together, since a body's text and parse
// tree live in the heap. Prints `{ stage, waiting, counted, retained, length }`.
import * as Redacted from "effect/Redacted";
import { Bodies } from "../../src/bodies.ts";
import { UPSTREAMS } from "../../src/grant.ts";
import { handle } from "../../src/handler.ts";
import { type JobRecord, memoryRecord } from "../../src/job.ts";
import type { Shapes } from "../../src/shape.ts";
import shapesJson from "../../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "../clock.ts";

export const STAGES = [
  "a body slot",
  "the credential",
  "admission",
  "the last access read",
  "the upstream fetch",
  "the answer streaming",
] as const;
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

// A body slot: another hold of this job's leaves too little room for this body.
const bodies = new Bodies(16 * 1024 * 1024, 8 * 1024 * 1024, clock.now);
const before = stage === "a body slot" ? await bodies.acquire(job, 2 * 1024 * 1024) : undefined;
const other = bodies.used;

let accesses = 0;
const record: JobRecord = {
  ...memory.record,
  access: async () => {
    accesses++;
    const a = await memory.record.access();
    return stage === "the last access read" && accesses === 2 ? held(a) : a;
  },
  admit: async (...args) => {
    if (stage !== "admission") return memory.record.admit(...args);
    waiting = true;
    return { _tag: "Wait", cap: "in-flight", ticket: 1 };
  },
};
const stream = new ReadableStream<Uint8Array>({
  start(c) {
    c.enqueue(
      new TextEncoder().encode(
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
      ),
    );
  },
});

await collect();
const start = used();
const task = handle(
  {
    job,
    record,
    credential: async () => {
      const key = { kind: "apiKey", key: Redacted.make("sk-ant-memory-stages") } as const;
      return stage === "the credential" ? held(key) : key;
    },
    shapes: shapesJson as unknown as Shapes,
    upstreams: UPSTREAMS,
    bodies,
    waitUntil: () => {},
    clock,
    // The platform's fetch has sent the body once it answers: this one keeps none of it.
    fetch: async () =>
      stage === "the upstream fetch"
        ? held(new Response(null, { status: 500 }))
        : new Response(stream, { status: 200 }),
  },
  request,
);
let answer: Response | undefined;
if (stage === "the answer streaming") {
  answer = await task;
  waiting = answer.status === 200;
}
for (let i = 0; i < 1_000 && !waiting && clock.sleeps === 0; i++) await turn();
if (stage === "a body slot") waiting = !read;
await collect();
const retained = used() - start;
console.log(JSON.stringify({ stage, waiting, counted: bodies.used - other, retained, length }));
// Let the call go: whatever it waits on settles, the deadline passes, the answer is let go.
before?.release();
let_go();
clock.advance(60_000);
await answer?.body?.cancel();
if (answer === undefined) await task;
