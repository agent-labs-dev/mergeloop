// The harness of the handler's generated runs (`sweeps/handlerInterleavings.test.ts`, its sample
// `handlerSample.test.ts`, and `sweeps/handlerPaths.test.ts`): one call, a trigger (the CLI hanging
// up, the job's deadline, the call's lease, the job's end) coming at a chosen microtask turn, the
// record's end writes going one way, and what happened logged; then the checks every run meets.
import * as Redacted from "effect/Redacted";
import { expect } from "vitest";
import { Bodies } from "../src/bodies.ts";
import { type Credential, UPSTREAMS } from "../src/grant.ts";
import { handle, type ModelProxy } from "../src/handler.ts";
import {
  type Access,
  CAPS,
  type JobRecord,
  type Memory,
  memoryRecord,
  mintToken,
} from "../src/job.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { type Captured, text } from "./upstream.ts";

export const shapes = shapesJson as unknown as Shapes;
export const TOKEN = mintToken();
export const MODEL = "claude-opus-5-5";
export const credential: Credential = {
  kind: "apiKey",
  key: Redacted.make("sk-ant-api03-PLANTED0harness"),
};
export const bodyOf = (model: string) =>
  text(
    JSON.stringify({
      model,
      max_tokens: 1024,
      stream: true,
      messages: [{ role: "user", content: "hi" }],
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
    }),
  );
export const BODY = bodyOf(MODEL);
export const HEADERS: Readonly<Record<string, string>> = {
  "content-type": "application/json",
  "x-api-key": TOKEN,
  "anthropic-version": "2023-06-01",
  "anthropic-beta": "claude-code-20250219",
  accept: "application/json",
  "x-app": "cli",
};
export const access = (): Access => ({
  token: TOKEN,
  running: true,
  deadline: T0 + 60_000,
  provider: "anthropic",
  model: MODEL,
});

export const TRIGGERS = ["hang-up", "deadline", "lease", "job end"] as const;
/**
 * How the record's end writes (settle, cut) go: at once; the first of each kind failing; the
 * first two of any kind failing (a settle at nothing that fails both its asks, then a cut that
 * would be taken); slow.
 */
export const WRITES = ["at once", "failing once", "failing twice", "slow"] as const;
export type Trigger = (typeof TRIGGERS)[number];
export type Writes = (typeof WRITES)[number];

/** `n` microtask turns. */
export const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

/** The captured stream's events, each with its blank line. */
export const eventsOf = (streamed: Captured) =>
  new TextDecoder()
    .decode(streamed.bytes)
    .split("\n\n")
    .filter((e) => e.length > 0)
    .map((e) => `${e}\n\n`);
export const ERROR_FRAME =
  'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"x"}}\n\n';
export const ERROR_BODY = '{"type":"error","error":{"type":"api_error","message":"x"}}';

/** `record`, each call logged, its end writes going as `writes` says; how many are in flight. */
export const recorder = (
  record: JobRecord,
  writes: Writes,
  log: Array<string>,
  gate: (name: string) => Promise<void> | undefined = () => undefined,
) => {
  let inFlight = 0;
  let asks = 0;
  const failed = new Set<string>();
  const end =
    (kind: "settle" | "cut", f: (id: number, ...a: Array<number>) => Promise<void>) =>
    async (id: number, ...a: Array<number>) => {
      await gate(kind);
      log.push(`${kind}:start`);
      inFlight++;
      asks++;
      try {
        if (writes === "slow") await turns(20);
        if (writes === "failing once" && !failed.has(kind)) {
          failed.add(kind);
          throw new Error(`${kind} failed`);
        }
        if (writes === "failing twice" && asks <= 2) throw new Error(`${kind} failed`);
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
      await gate(name);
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
      await gate("record.answered");
      return record.answered(o);
    },
    event: port("record.event", record.event),
    ended: port("record.ended", record.ended),
  };
  return { recorded, port, inFlight: () => inFlight };
};

/** The trigger, come now. */
export const fire = (
  trigger: Trigger,
  leaving: AbortController,
  clock: TestClock,
  memory: Memory,
) => {
  if (trigger === "hang-up") leaving.abort();
  else if (trigger === "deadline") clock.advance(61_000);
  else if (trigger === "lease") clock.advance(31_000);
  else {
    if (memory.access !== undefined) memory.access = { ...memory.access, running: false };
    clock.advance(10_000);
  }
};

/** A provider's answer whose body is `chunks`, each pulled `slow` turns after it is asked for. */
export const answerOf = (
  log: Array<string>,
  chunks: ReadonlyArray<Uint8Array>,
  slow: number,
  breaks: boolean,
  onWhole: () => void,
  gate: (name: string) => Promise<void> | undefined = () => undefined,
) => {
  let i = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        log.push("answer.read");
        await gate("answer.read");
        await turns(slow);
        if (i < chunks.length) c.enqueue(chunks[i++] as Uint8Array);
        else if (breaks) c.error(new Error("connection reset"));
        else {
          onWhole();
          c.close();
        }
      },
    },
    { highWaterMark: 0 },
  );
};

/** What one run saw, for `checked`. */
export interface Ran {
  readonly log: ReadonlyArray<string>;
  readonly memory: Memory;
  readonly clock: TestClock;
  readonly writes: Writes;
  /** Where in `log` the CLI hung up, or -1. */
  readonly hungUp: number;
  readonly upstreamSignal: AbortSignal | undefined;
  /** The provider answered with a non-2xx status. */
  readonly erred: boolean;
  /** The provider's answer was over as it came, or read to its end. */
  readonly whole: boolean;
  /** The CLI hung up after the call had handed its answer off: the call did not hear it. */
  readonly handedOff: boolean;
}

/** What lets go, reads under way, and what the call was once its answer was the CLI's. */
const LETS_GO =
  /^(settle|cut):|^record\.withdraw$|^record\.answered:(other|model-response)$|^answer\.read$|^body\.read$|^cli:/;

/**
 * The checks every run meets: `handle` never throws; (a) the usage reaches the CLI only after a
 * settle committed, never after a cut began; (b) a provider's error is never charged, and no cut is
 * ever asked for it; (c) the CLI's stream ends with no write to the record in flight; at most one
 * end commits; nothing stays in flight unless the record took no end (left to its lease); nothing
 * polls on; once the CLI has hung up nothing is asked of the provider and nothing recorded but
 * what lets go, and the provider's call is aborted unless it was over. Once the answer is the
 * CLI's (`handedOff`), the relay hears the CLI go only at its stream's cancel: a refusal the
 * provider gave before then (its error frame) is the provider's.
 */
export const checked = (r: Ran, label: string, trigger: Trigger) => {
  expect([label, r.log.filter((x) => x.startsWith("cli:threw"))]).toEqual([label, []]);
  const usage = r.log.indexOf("cli:usage");
  if (usage >= 0) {
    const before = r.log.slice(0, usage);
    expect([label, before.includes("settle:commit"), before.includes("cut:start")]).toEqual([
      label,
      true,
      false,
    ]);
  }
  if (r.erred)
    expect([label, r.memory.spent, r.log.includes("cut:start")]).toEqual([label, 0, false]);
  for (const e of r.log.filter((x) => /^cli:(close|error|cancel):/.test(x)))
    expect([label, e.endsWith(":0")]).toEqual([label, true]);
  const commits = r.log.filter((x) => x.endsWith(":commit")).length;
  // Left in flight only when the record took no end: then it is the lease's.
  const leased = r.writes === "failing twice" && commits === 0 ? 0 : r.memory.inFlight.size;
  expect([label, commits <= 1, leased, r.clock.polls()]).toEqual([label, true, 0, 0]);
  if (trigger === "hang-up" && r.hungUp >= 0) {
    const after = r.log.slice(r.hungUp);
    const cancel = after.findIndex((x) => x.startsWith("cli:cancel"));
    const provider = (x: string, k: number) =>
      r.handedOff && x === "record.answered:refusal" && (cancel < 0 || k < cancel);
    expect([label, after.filter((x, k) => !LETS_GO.test(x) && !provider(x, k))]).toEqual([
      label,
      [],
    ]);
    if (r.upstreamSignal !== undefined && !r.whole)
      expect([label, r.upstreamSignal.aborted]).toEqual([label, true]);
  }
};

/** The answers of the interleavings: a stream, broken or not; a provider's error; a 204; a frame. */
export const ANSWERS = [
  "stream",
  "stream broken",
  "error, quick",
  "error, slow",
  "a 204",
  "an error frame",
] as const;
export type Answer = (typeof ANSWERS)[number];

/**
 * One call of the interleavings, the trigger coming `at` microtask turns after it begins (none:
 * never); a CLI that does not `read` drops its answer.
 */
export const interleaved = async (
  streamed: Captured,
  trigger: Trigger,
  answer: Answer,
  writes: Writes,
  at: number | undefined,
  reads = true,
) => {
  const clock = new TestClock();
  // The lease ends first only when it is the trigger.
  const callMs = trigger === "lease" ? 30_000 : 120_000;
  const { record, memory } = memoryRecord(access(), { ...CAPS, callMs });
  const leaving = new AbortController();
  const log: Array<string> = [];
  let hungUp = -1;
  let handedOff = false;
  const { recorded, port, inFlight } = recorder(record, writes, log);
  let upstreamSignal: AbortSignal | undefined;
  let erred = false;
  let whole = false;
  const half = (b: Uint8Array) => [b.slice(0, b.length >> 1), b.slice(b.length >> 1)];
  const frame = text(`${eventsOf(streamed)[0]}${ERROR_FRAME}`);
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
      const body = (chunks: ReadonlyArray<Uint8Array>, slow: number, breaks: boolean) =>
        answerOf(log, chunks, slow, breaks, () => {
          whole = true;
        });
      const sse = { "content-type": "text/event-stream" };
      if (answer === "a 204") {
        whole = true;
        return new Response(null, { status: 204 });
      }
      if (answer === "an error frame")
        return new Response(body([frame], 1, false), { status: 200, headers: sse });
      if (answer === "stream" || answer === "stream broken")
        return new Response(
          body(
            answer === "stream" ? half(streamed.bytes) : [half(streamed.bytes)[0] as Uint8Array],
            1,
            answer === "stream broken",
          ),
          { status: 200, headers: sse },
        );
      erred = true;
      const error = text(ERROR_BODY);
      return new Response(
        answer === "error, slow" ? body(half(error), 10, false) : body([error], 1, false),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    },
  };
  let ticks = 0;
  let done = false;
  // The trigger's clock: one microtask turn at a time, alongside the call.
  const ticking = (async () => {
    while (!done) {
      if (ticks === at) {
        const aborted = upstreamSignal?.aborted;
        if (trigger === "hang-up") hungUp = log.length;
        fire(trigger, leaving, clock, memory);
        // A call sent whose provider's call the hang-up did not abort: its answer was the CLI's.
        handedOff = aborted !== undefined && (aborted || upstreamSignal?.aborted === false);
      }
      ticks++;
      await Promise.resolve();
    }
  })();
  const request = new Request("http://proxy/anthropic/v1/messages?beta=true", {
    method: "POST",
    headers: { ...HEADERS, "content-length": String(BODY.length) },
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
        log.push(`cli:cancel:${inFlight()}`);
        break;
      }
      const r = await reader.read().then(
        (x) => x,
        () => undefined,
      );
      if (r === undefined) {
        log.push(`cli:error:${inFlight()}`);
        break;
      }
      if (r.done) {
        log.push(`cli:close:${inFlight()}`);
        break;
      }
      const s = new TextDecoder().decode(r.value);
      log.push(
        s.includes("message_delta") || s.includes("message_stop") ? "cli:usage" : "cli:chunk",
      );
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
  const ran: Ran = { log, memory, clock, writes, hungUp, upstreamSignal, erred, whole, handedOff };
  return { ...ran, ticks };
};
