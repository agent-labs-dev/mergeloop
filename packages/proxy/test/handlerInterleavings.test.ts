// Every turn of a call, generated (review 7, I4, I10): the CLI hanging up, the job's deadline,
// the call's lease and the job's end (heard at a poll), each coming at every microtask turn a call
// takes, for each kind of answer (a stream; a stream broken midway; a provider's error, quick or
// slow) and each way the record's end writes go (at once; failing once; slow). In every case:
// (a) the usage held reaches the CLI only after a settle has committed, never after a cut began;
// (b) a provider's error is never charged;
// (c) the CLI's stream ends only once no write to the record is in flight;
// the call ends at the record at most once, nothing stays in flight, nothing polls on, once the
// CLI has hung up nothing is asked of the provider and nothing recorded but what lets go, and
// `handle` never throws. The other ways a call goes are in `handlerPaths.test.ts`.
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { Bodies } from "../src/bodies.ts";
import { type Credential, UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy } from "../src/handler.ts";
import { type Access, CAPS, type JobRecord, memoryRecord, mintToken } from "../src/job.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { type Captured, capture, text } from "./upstream.ts";

const shapes = shapesJson as unknown as Shapes;
const TOKEN = mintToken();
const MODEL = "claude-opus-5-5";
const credential: Credential = { kind: "apiKey", key: Redacted.make("sk-ant-api03-PLANTED0turns") };
const BODY = text(
  JSON.stringify({
    model: MODEL,
    max_tokens: 1024,
    stream: true,
    messages: [{ role: "user", content: "hi" }],
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
  }),
);

const TRIGGERS = ["hang-up", "deadline", "lease", "job end"] as const;
const ANSWERS = ["stream", "stream broken", "error, quick", "error, slow"] as const;
const WRITES = ["at once", "failing once", "slow"] as const;
type Trigger = (typeof TRIGGERS)[number];
type Answer = (typeof ANSWERS)[number];
type Writes = (typeof WRITES)[number];

/** `n` microtask turns. */
const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

let streamed: Captured;

/** One call, the trigger coming `at` microtask turns after it begins (none: never). */
const run = async (
  trigger: Trigger,
  answer: Answer,
  writes: Writes,
  at: number | undefined,
  reads = true,
) => {
  const clock = new TestClock();
  const access: Access = {
    token: TOKEN,
    running: true,
    deadline: T0 + 60_000,
    provider: "anthropic",
    model: MODEL,
  };
  // The lease ends first only when it is the trigger.
  const callMs = trigger === "lease" ? 30_000 : 120_000;
  const { record, memory } = memoryRecord(access, { ...CAPS, callMs });
  const leaving = new AbortController();
  const log: Array<string> = [];
  let hungUp = -1;
  let inFlight = 0;
  const failed = new Set<string>();
  const end =
    (kind: "settle" | "cut", f: (id: number, ...a: Array<number>) => Promise<void>) =>
    async (id: number, ...a: Array<number>) => {
      log.push(`${kind}:start`);
      inFlight++;
      try {
        if (writes === "slow") await turns(20);
        if (writes === "failing once" && !failed.has(kind)) {
          failed.add(kind);
          throw new Error(`${kind} failed`);
        }
        await f(id, ...a);
        log.push(`${kind}:commit`);
      } catch (e) {
        log.push(`${kind}:fail`);
        throw e;
      } finally {
        inFlight--;
      }
    };
  const port =
    <A extends Array<unknown>, R>(name: string, f: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      log.push(name);
      return f(...a);
    };
  const recorded: JobRecord = {
    access: port("record.access", record.access),
    admit: port("record.admit", record.admit),
    withdraw: port("record.withdraw", record.withdraw),
    settle: end("settle", record.settle as never),
    cut: end("cut", record.cut as never),
    answered: async (o) => {
      log.push(`record.answered:${o}`);
      return record.answered(o);
    },
    event: port("record.event", record.event),
    ended: port("record.ended", record.ended),
  };
  let upstreamSignal: AbortSignal | undefined;
  /** The provider answered with its error: from here it must never be charged. */
  let erred = false;
  /** The provider's answer was read to its end. */
  let whole = false;
  const half = (b: Uint8Array) => [b.slice(0, b.length >> 1), b.slice(b.length >> 1)];
  const body = (chunks: ReadonlyArray<Uint8Array>, slow: boolean, breaks: boolean) => {
    let i = 0;
    return new ReadableStream<Uint8Array>(
      {
        async pull(c) {
          log.push("answer.read");
          await turns(slow ? 10 : 1);
          if (i < chunks.length) c.enqueue(chunks[i++] as Uint8Array);
          else if (breaks) c.error(new Error("connection reset"));
          else {
            whole = true;
            c.close();
          }
        },
      },
      { highWaterMark: 0 },
    );
  };
  const proxy: ModelProxy = {
    job: "job-a",
    record: recorded,
    credential: port("credential", async () => credential),
    shapes,
    upstreams: UPSTREAMS,
    bodies: (() => {
      const real = new Bodies(undefined, undefined, clock.now);
      return {
        acquire: (job: string, n: number, signal?: AbortSignal) => {
          log.push("bodies.acquire");
          return real.acquire(job, n, signal);
        },
      } as unknown as Bodies;
    })(),
    waitUntil: () => {},
    clock,
    fetch: async (_url, init) => {
      log.push("fetch");
      upstreamSignal = init.signal as AbortSignal;
      await turns(1);
      if (upstreamSignal.aborted) throw new Error("aborted");
      const error = text('{"type":"error","error":{"type":"api_error","message":"x"}}');
      erred = answer.startsWith("error");
      return answer === "stream" || answer === "stream broken"
        ? new Response(
            body(
              answer === "stream" ? half(streamed.bytes) : [half(streamed.bytes)[0] as Uint8Array],
              false,
              answer === "stream broken",
            ),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          )
        : new Response(
            body(answer === "error, slow" ? half(error) : [error], answer === "error, slow", false),
            {
              status: 500,
              headers: { "content-type": "application/json" },
            },
          );
    },
  };
  const fire = () => {
    if (trigger === "hang-up") {
      hungUp = log.length;
      leaving.abort();
    } else if (trigger === "deadline") clock.advance(61_000);
    else if (trigger === "lease") clock.advance(31_000);
    else {
      if (memory.access !== undefined) memory.access = { ...memory.access, running: false };
      clock.advance(10_000);
    }
  };
  let ticks = 0;
  let done = false;
  // The trigger's clock: one microtask turn at a time, alongside the call.
  const ticking = (async () => {
    while (!done) {
      if (ticks === at) fire();
      ticks++;
      await Promise.resolve();
    }
  })();
  const request = new Request("http://proxy/anthropic/v1/messages?beta=true", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(BODY.length),
      "x-api-key": TOKEN,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "claude-code-20250219",
      accept: "application/json",
      "x-app": "cli",
    },
    body: BODY,
    signal: leaving.signal,
  });
  try {
    const res = await handle(proxy, request);
    // A CLI that never reads drops the answer: only the call's own end can end it.
    const reader = reads ? res.body?.getReader() : undefined;
    for (;;) {
      if (reader === undefined) break;
      if (leaving.signal.aborted) {
        await reader.cancel().catch(() => {});
        log.push(`cli:cancel:${inFlight}`);
        break;
      }
      const r = await reader.read().then(
        (x) => x,
        () => undefined,
      );
      if (r === undefined) {
        log.push(`cli:error:${inFlight}`);
        break;
      }
      if (r.done) {
        log.push(`cli:close:${inFlight}`);
        break;
      }
      const s = new TextDecoder().decode(r.value);
      if (s.includes("message_delta") || s.includes("message_stop")) log.push("cli:usage");
      else log.push("cli:chunk");
    }
  } catch (e) {
    // Never: whatever the record does, `handle` answers the CLI (review 8, J7).
    log.push(`cli:threw:${String(e)}`);
  }
  // Writes still settling after the response: let them, as the platform's keeping does.
  await turns(200);
  done = true;
  await ticking;
  // An answer never read ends at the call's lease at the latest: let the clock pass it.
  if (!reads) clock.advance(200_000);
  await turns(200);
  return { log, memory, clock, ticks, hungUp, upstreamSignal, erred, whole };
};

describe("every turn of a call, every trigger, every answer, every way the record's writes go (review 7, I4, I10)", () => {
  it("records a stream to relay", async () => {
    streamed = await capture("messages", { text: "Done." }, MODEL);
    expect(streamed.bytes.length).toBeGreaterThan(0);
  });

  for (const trigger of TRIGGERS)
    for (const answer of ANSWERS)
      it(`${trigger}, ${answer}: at every turn, for every way the record's writes go`, async () => {
        let cases = 0;
        // The clock's triggers also come for a CLI that never reads a stream.
        const ways = [true, ...(trigger !== "hang-up" && answer === "stream" ? [false] : [])];
        for (const writes of WRITES)
          for (const reads of ways) {
            const dry = await run(trigger, answer, writes, undefined, reads);
            expect(dry.ticks).toBeGreaterThan(20);
            for (let at = 0; at <= dry.ticks; at++) {
              const r = await run(trigger, answer, writes, at, reads);
              const label = JSON.stringify({ trigger, answer, writes, at, reads });
              const i = (s: string) => r.log.indexOf(s);
              expect([label, r.log.filter((x) => x.startsWith("cli:threw"))]).toEqual([label, []]);
              // (a) The usage reaches the CLI only after a settle has committed, never after a cut began.
              const usage = i("cli:usage");
              if (usage >= 0) {
                const before = r.log.slice(0, usage);
                expect([
                  label,
                  before.includes("settle:commit"),
                  before.includes("cut:start"),
                ]).toEqual([label, true, false]);
              }
              // (b) A provider's error, once it has answered with it, is never charged, whenever
              // anything comes. (A call aborted before the provider answers is cut, as sent.)
              if (r.erred) expect([label, r.memory.spent]).toEqual([label, 0]);
              // (c) The CLI's stream ends with no write to the record in flight.
              for (const e of r.log.filter((x) => /^cli:(close|error|cancel):/.test(x)))
                expect([label, e.endsWith(":0")]).toEqual([label, true]);
              // At most one end commits; none left in flight, none polling.
              const commits = r.log.filter((x) => x.endsWith(":commit")).length;
              expect([label, commits <= 1, r.memory.inFlight.size, r.clock.polls()]).toEqual([
                label,
                true,
                0,
                0,
              ]);
              // After a hang-up: nothing asked of the provider, nothing recorded but what lets go.
              if (trigger === "hang-up" && r.hungUp >= 0) {
                const after = r.log.slice(r.hungUp);
                // What lets go, reads under way, and what the call was once its answer was the CLI's
                // (never a refusal: the CLI's going caused none).
                const letsGo =
                  /^(settle|cut):|^record\.withdraw$|^record\.answered:(other|model-response)$|^answer\.read$|^cli:/;
                expect([label, after.filter((x) => !letsGo.test(x))]).toEqual([label, []]);
                if (r.upstreamSignal !== undefined && !r.whole)
                  expect([label, r.upstreamSignal.aborted]).toEqual([label, true]);
              }
              cases++;
            }
          }
        expect(cases).toBeGreaterThan(60);
      });
});
