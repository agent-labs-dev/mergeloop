// Every turn of every other way a call goes (review 8, family 6), the companion of
// `handlerInterleavings.test.ts`: the CLI hanging up, the job's deadline, the call's lease and the
// job's end, each at every microtask turn, on each path that file does not take, from a token
// refused to a CLI cancelling mid-read. Each path records which of `Held`'s methods it reaches, and
// the last test fails if any method on `Held`'s prototype is reached by none. The checks are that
// file's: (a) the usage reaches the CLI only after a settle committed, never after a cut began;
// (b) a provider's error is never charged; (c) the CLI's stream ends with no write in flight; at
// most one end commits, nothing stays in flight, nothing polls on, nothing is asked after a
// hang-up; and `handle` never throws.
import * as Redacted from "effect/Redacted";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Bodies, JOB_BODIES } from "../src/bodies.ts";
import { type Credential, UPSTREAMS } from "../src/grant.ts";
import { Held, handle, MAX_BODY, type ModelProxy } from "../src/handler.ts";
import { type Access, CAPS, type JobRecord, memoryRecord, mintToken } from "../src/job.ts";
import type { Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };
import { T0, TestClock } from "./clock.ts";
import { type Captured, capture, text } from "./upstream.ts";

const shapes = shapesJson as unknown as Shapes;
const TOKEN = mintToken();
const MODEL = "claude-opus-5-5";
const credential: Credential = { kind: "apiKey", key: Redacted.make("sk-ant-api03-PLANTED0paths") };
const bodyOf = (model: string) =>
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
const BODY = bodyOf(MODEL);

const PATHS = [
  "the token refused",
  "a front refusal",
  "no length (411)",
  "a length that is no number (400)",
  "a length too long (413)",
  "no credential",
  "a body refused",
  "the body's room waited for",
  "the body's read timing out",
  "an admit that waits, then admitted",
  "an admit that waits, then withdrawn and capped",
  "capped at once",
  "the provider unreachable",
  "a 204",
  "an error frame before output",
  "an error frame after output",
  "a stream in one chunk",
  "the CLI cancelling during a read",
] as const;
type Path = (typeof PATHS)[number];
/** The paths on which a call is sent: there the record's end writes go each way. */
const SENT: ReadonlySet<Path> = new Set([
  "an admit that waits, then admitted",
  "the provider unreachable",
  "a 204",
  "an error frame before output",
  "an error frame after output",
  "a stream in one chunk",
  "the CLI cancelling during a read",
]);
const TRIGGERS = ["hang-up", "deadline", "lease", "job end"] as const;
const WRITES = ["at once", "failing once", "slow"] as const;
type Trigger = (typeof TRIGGERS)[number];
type Writes = (typeof WRITES)[number];

const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

let streamed: Captured;
/** The captured stream's events, each with its blank line. */
const events = () =>
  new TextDecoder()
    .decode(streamed.bytes)
    .split("\n\n")
    .filter((e) => e.length > 0)
    .map((e) => `${e}\n\n`);
const ERROR_FRAME =
  'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"x"}}\n\n';

/** The `Held` methods reached: by every run, and by each path's. */
const reached = new Set<string>();
const byPath = new Map<Path, Set<string>>();
let current: Set<string> | undefined;
const METHODS = Object.getOwnPropertyNames(Held.prototype).filter((n) => n !== "constructor");
const proto = Held.prototype as unknown as Record<string, (...a: Array<unknown>) => unknown>;
const originals = new Map<string, (...a: Array<unknown>) => unknown>();

beforeAll(() => {
  for (const name of METHODS) {
    const f = proto[name] as (...a: Array<unknown>) => unknown;
    originals.set(name, f);
    proto[name] = function (this: unknown, ...a: Array<unknown>) {
      reached.add(name);
      current?.add(name);
      return f.apply(this, a);
    };
  }
});
afterAll(() => {
  for (const [name, f] of originals) proto[name] = f;
});

const run = async (path: Path, trigger: Trigger, writes: Writes, at: number | undefined) => {
  const clock = new TestClock();
  const access: Access = {
    token: TOKEN,
    running: true,
    deadline: T0 + 60_000,
    provider: "anthropic",
    model: MODEL,
  };
  const callMs = trigger === "lease" ? 30_000 : 120_000;
  const waits = path.startsWith("an admit that waits");
  const caps = {
    ...CAPS,
    callMs,
    ...(waits ? { inFlight: 1 } : {}),
    ...(path === "capped at once" ? { requests: 0 } : {}),
  };
  const { record, memory } = memoryRecord(access, caps);
  // Another call holding the one place: it ends at the first wait, or never.
  const other = waits ? await record.admit("generation", "usd", 0.01, T0) : undefined;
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
  let whole = false;
  const half = (b: Uint8Array) => [b.slice(0, b.length >> 1), b.slice(b.length >> 1)];
  const answerOf = (chunks: ReadonlyArray<Uint8Array>, slow: number) => {
    let i = 0;
    return new ReadableStream<Uint8Array>(
      {
        async pull(c) {
          log.push("answer.read");
          await turns(slow);
          if (i < chunks.length) c.enqueue(chunks[i++] as Uint8Array);
          else {
            whole = true;
            c.close();
          }
        },
      },
      { highWaterMark: 0 },
    );
  };
  const sse = (status: number, chunks: ReadonlyArray<Uint8Array>, slow = 1) =>
    new Response(answerOf(chunks, slow), {
      status,
      headers: { "content-type": "text/event-stream" },
    });
  const bodies = new Bodies(undefined, undefined, clock.now);
  // The job's own room taken by another body, given back once this one waits for its turn.
  const taken =
    path === "the body's room waited for" ? await bodies.acquire("job-a", JOB_BODIES) : undefined;
  const bodyMs = 5_000;
  const proxy: ModelProxy = {
    job: "job-a",
    record: recorded,
    credential: port("credential", async () => (path === "no credential" ? null : credential)),
    shapes,
    upstreams: UPSTREAMS,
    bodies: {
      acquire: (job: string, n: number, signal?: AbortSignal) => {
        log.push("bodies.acquire");
        const held = bodies.acquire(job, n, signal);
        if (taken !== undefined) void turns(3).then(() => taken.release());
        return held;
      },
    } as unknown as Bodies,
    waitUntil: () => {},
    clock: {
      ...clock,
      sleep: (ms, signal) => {
        log.push("clock.sleep");
        if (path === "an admit that waits, then admitted" && other?._tag === "Admitted")
          void record.settle(other.id, 0);
        return clock.sleep(ms, signal);
      },
    },
    waitStepsMs: [100, 200],
    // The handler's own wait, shorter than the record's: it gives up its place itself.
    waitMs: 300,
    bodyMs,
    fetch: async (_url, init) => {
      log.push("fetch");
      upstreamSignal = init.signal as AbortSignal;
      await turns(1);
      if (upstreamSignal.aborted) throw new Error("aborted");
      // An answer that is over as it comes: nothing of it is left to abort.
      if (path === "the provider unreachable") {
        whole = true;
        throw new Error("connection refused");
      }
      if (path === "a 204") {
        whole = true;
        return new Response(null, { status: 204 });
      }
      const e = events();
      if (path === "an error frame before output")
        return sse(200, [text(e[0] as string), text(ERROR_FRAME)]);
      if (path === "an error frame after output")
        return sse(200, [text(e.slice(0, 3).join("")), text(ERROR_FRAME)]);
      if (path === "a stream in one chunk") return sse(200, [streamed.bytes]);
      if (path === "the CLI cancelling during a read") return sse(200, half(streamed.bytes), 10);
      return sse(200, half(streamed.bytes));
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
  const ticking = (async () => {
    while (!done) {
      if (ticks === at) fire();
      ticks++;
      await Promise.resolve();
    }
  })();
  const sent = path === "a body refused" ? bodyOf("claude-other-model") : BODY;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "content-length": String(sent.length),
    "x-api-key": path === "the token refused" ? mintToken() : TOKEN,
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "claude-code-20250219",
    accept: "application/json",
    "x-app": "cli",
  };
  if (path === "a front refusal") headers["x-unrecorded"] = "1";
  if (path === "no length (411)") delete headers["content-length"];
  if (path === "a length that is no number (400)") headers["content-length"] = "12x";
  if (path === "a length too long (413)") headers["content-length"] = String(MAX_BODY + 1);
  // A body that never comes: its read's time runs out, moved on as the read begins.
  const stalled = new ReadableStream<Uint8Array>(
    {
      pull() {
        log.push("body.read");
        clock.advance(bodyMs);
        return new Promise<void>(() => {});
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request("http://proxy/anthropic/v1/messages?beta=true", {
    method: "POST",
    headers,
    body: path === "the body's read timing out" ? stalled : sent,
    signal: leaving.signal,
    duplex: "half",
  } as RequestInit);
  let status: number | undefined;
  try {
    const res = await handle(proxy, request);
    status = res.status;
    const reader = res.body?.getReader();
    for (let read = 0; ; read++) {
      if (reader === undefined) break;
      if (leaving.signal.aborted) {
        await reader.cancel().catch(() => {});
        log.push(`cli:cancel:${inFlight}`);
        break;
      }
      const reading = reader.read().then(
        (x) => x,
        () => undefined,
      );
      // The CLI goes while its second read is under way, not between reads.
      if (path === "the CLI cancelling during a read" && read === 1) {
        await turns(3);
        await reader.cancel().catch(() => {});
        await reading;
        log.push(`cli:cancel:${inFlight}`);
        break;
      }
      const r = await reading;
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
    log.push(`cli:threw:${String(e)}`);
  }
  await turns(200);
  done = true;
  await ticking;
  await turns(200);
  // The other call's place and the other body's room are their own: given back here, so what is
  // left is this call's.
  if (other?._tag === "Admitted") await record.settle(other.id, 0);
  taken?.release();
  return { log, memory, clock, ticks, hungUp, upstreamSignal, whole, status, bodies };
};

describe("every turn of every other way a call goes (review 8, family 6)", () => {
  it("records a stream to relay", async () => {
    streamed = await capture("messages", { text: "Done." }, MODEL);
    expect(events().length).toBe(6);
  });

  for (const path of PATHS)
    it(`${path}: every trigger at every turn`, async () => {
      const mine = new Set<string>();
      byPath.set(path, mine);
      let cases = 0;
      for (const trigger of TRIGGERS)
        for (const writes of SENT.has(path) ? WRITES : WRITES.slice(0, 1)) {
          current = mine;
          const dry = await run(path, trigger, writes, undefined);
          expect(dry.ticks).toBeGreaterThan(20);
          for (let at = 0; at <= dry.ticks; at++) {
            const r = await run(path, trigger, writes, at);
            const label = JSON.stringify({ path, trigger, writes, at });
            const i = (s: string) => r.log.indexOf(s);
            // `handle` never throws: whatever the record does, the CLI gets an answer.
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
            // (b) No path here is a provider's error status: only a stream's own end charges it.
            // (c) The CLI's stream ends with no write to the record in flight.
            for (const e of r.log.filter((x) => /^cli:(close|error|cancel):/.test(x)))
              expect([label, e.endsWith(":0")]).toEqual([label, true]);
            const commits = r.log.filter((x) => x.endsWith(":commit")).length;
            expect([
              label,
              commits <= 1,
              r.memory.inFlight.size,
              r.clock.polls(),
              r.bodies.used,
            ]).toEqual([label, true, 0, 0, 0]);
            if (trigger === "hang-up" && r.hungUp >= 0) {
              const after = r.log.slice(r.hungUp);
              const letsGo =
                /^(settle|cut):|^record\.withdraw$|^record\.answered:(other|model-response)$|^answer\.read$|^body\.read$|^cli:/;
              // Once the answer is the CLI's, the relay hears the CLI go only at its stream's cancel:
              // a refusal the provider gave before then (its error frame) is the provider's.
              const handedOff = r.log.slice(0, r.hungUp).includes("cli:chunk");
              const cancel = after.findIndex((x) => x.startsWith("cli:cancel"));
              const provider = (x: string, k: number) =>
                handedOff && x === "record.answered:refusal" && (cancel < 0 || k < cancel);
              expect([label, after.filter((x, k) => !letsGo.test(x) && !provider(x, k))]).toEqual([
                label,
                [],
              ]);
              if (r.upstreamSignal !== undefined && !r.whole)
                expect([label, r.upstreamSignal.aborted]).toEqual([label, true]);
            }
            cases++;
          }
        }
      current = undefined;
      expect(cases).toBeGreaterThan(80);
    });

  it("reaches every one of `Held`'s methods", () => {
    if (process.env.HELD_REACHED !== undefined)
      console.log(
        JSON.stringify(
          Object.fromEntries([...byPath].map(([p, s]) => [p, [...s].sort()])),
          null,
          1,
        ),
      );
    expect(METHODS.length).toBeGreaterThan(20);
    expect(METHODS.filter((m) => !reached.has(m))).toEqual([]);
  });
});
