// Every turn of every other way a call goes (review 8, family 6), the companion of
// `handlerInterleavings.test.ts`: the CLI hanging up, the job's deadline, the call's lease and the
// job's end, each at every microtask turn, on each path that file does not take, from a job over at
// its first ask to a CLI cancelling mid-read; on each path that sends, for each way the record's
// end writes go. Each path records which of `Held`'s methods it reaches, and the last test fails
// if any method on `Held`'s prototype is reached by none. The checks are `handlerHarness.ts`'s
// (`checked`), and the body's room is given back whole.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Bodies, JOB_BODIES } from "../../src/bodies.ts";
import { UPSTREAMS } from "../../src/grant.ts";
import { Held, handle, MAX_BODY, type ModelProxy } from "../../src/handler.ts";
import { CAPS, memoryRecord, mintToken } from "../../src/job.ts";
import { MAX_ERROR } from "../../src/reduce.ts";
import { T0, TestClock } from "../clock.ts";
import {
  access,
  answerOf,
  BODY,
  bodyOf,
  checked,
  credential,
  ERROR_FRAME,
  eventsOf,
  fire,
  HEADERS,
  MODEL,
  recorder,
  shapes,
  TRIGGERS,
  type Trigger,
  turns,
  WRITES,
  type Writes,
} from "../handlerHarness.ts";
import { type Captured, capture, text } from "../upstream.ts";

const PATHS = [
  "the job over at its first ask",
  "the token refused",
  "a front refusal",
  "no length (411)",
  "a length that is no number (400)",
  "a length too long (413)",
  "no credential",
  "a body longer than its length",
  "a body refused",
  "the body's room waited for",
  "the body's read timing out",
  "an admit that waits, then admitted",
  "an admit that waits, then withdrawn and capped",
  "capped at once",
  "the provider unreachable",
  "an error past MAX_ERROR",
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
  "an error past MAX_ERROR",
  "a 204",
  "an error frame before output",
  "an error frame after output",
  "a stream in one chunk",
  "the CLI cancelling during a read",
]);

/** What the CLI is answered on the paths review 9 found unreached (Section C.6), untriggered. */
const ANSWERED: ReadonlyMap<Path, number> = new Map([
  ["the job over at its first ask", 400],
  ["a body longer than its length", 400],
  ["an error past MAX_ERROR", 500],
  ["a 204", 502],
]);

let streamed: Captured;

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
  const callMs = trigger === "lease" ? 30_000 : 120_000;
  const waits = path.startsWith("an admit that waits");
  const caps = {
    ...CAPS,
    callMs,
    ...(waits ? { inFlight: 1 } : {}),
    ...(path === "capped at once" ? { requests: 0 } : {}),
  };
  const { record, memory } = memoryRecord(
    path === "the job over at its first ask" ? { ...access(), running: false } : access(),
    caps,
  );
  // Another call holding the one place: it ends at the first wait, or never.
  const other = waits ? await record.admit("generation", "usd", 0.01, T0) : undefined;
  const leaving = new AbortController();
  const log: Array<string> = [];
  let hungUp = -1;
  let handedOff = false;
  const { recorded, port, inFlight } = recorder(record, writes, log);
  let upstreamSignal: AbortSignal | undefined;
  let whole = false;
  let erred = false;
  const half = (b: Uint8Array) => [b.slice(0, b.length >> 1), b.slice(b.length >> 1)];
  const sse = (status: number, chunks: ReadonlyArray<Uint8Array>, slow = 1) =>
    new Response(
      answerOf(log, chunks, slow, false, () => {
        whole = true;
      }),
      { status, headers: { "content-type": "text/event-stream" } },
    );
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
      if (path === "an error past MAX_ERROR") {
        // Read until it passes the bound, then let go: the CLI gets the provider's status.
        erred = true;
        const piece = new Uint8Array((MAX_ERROR >> 1) + 1).fill(0x20);
        return sse(500, [piece, piece, piece]);
      }
      const e = eventsOf(streamed);
      if (path === "an error frame before output")
        return sse(200, [text(e[0] as string), text(ERROR_FRAME)]);
      if (path === "an error frame after output")
        return sse(200, [text(e.slice(0, 3).join("")), text(ERROR_FRAME)]);
      if (path === "a stream in one chunk") return sse(200, [streamed.bytes]);
      if (path === "the CLI cancelling during a read") return sse(200, half(streamed.bytes), 10);
      return sse(200, half(streamed.bytes));
    },
  };
  let ticks = 0;
  let done = false;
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
  const sent = path === "a body refused" ? bodyOf("claude-other-model") : BODY;
  const headers: Record<string, string> = {
    ...HEADERS,
    "content-length": String(sent.length),
    "x-api-key": path === "the token refused" ? mintToken() : (HEADERS["x-api-key"] as string),
  };
  if (path === "a front refusal") headers["x-unrecorded"] = "1";
  if (path === "no length (411)") delete headers["content-length"];
  if (path === "a length that is no number (400)") headers["content-length"] = "12x";
  if (path === "a length too long (413)") headers["content-length"] = String(MAX_BODY + 1);
  // More bytes than it states: the read stops at the first past the length.
  if (path === "a body longer than its length") headers["content-length"] = String(sent.length - 1);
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
        log.push(`cli:cancel:${inFlight()}`);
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
        log.push(`cli:cancel:${inFlight()}`);
        break;
      }
      const r = await reading;
      if (r === undefined) {
        log.push(`cli:error:${inFlight()}`);
        break;
      }
      if (r.done) {
        log.push(`cli:close:${inFlight()}`);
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
  return {
    log,
    memory,
    clock,
    writes,
    ticks,
    hungUp,
    upstreamSignal,
    erred,
    whole,
    handedOff,
    status,
    bodies,
  };
};

describe("every turn of every other way a call goes (review 8, family 6)", () => {
  it("records a stream to relay", async () => {
    streamed = await capture("messages", { text: "Done." }, MODEL);
    expect(eventsOf(streamed).length).toBe(6);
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
          expect(dry.ticks).toBeGreaterThan(path === "the job over at its first ask" ? 5 : 20);
          if (ANSWERED.has(path) && trigger !== "lease")
            expect([path, writes, dry.status]).toEqual([path, writes, ANSWERED.get(path)]);
          for (let at = 0; at <= dry.ticks; at++) {
            const r = await run(path, trigger, writes, at);
            const label = JSON.stringify({ path, trigger, writes, at });
            checked(r, label, trigger);
            expect([label, r.bodies.used]).toEqual([label, 0]);
            cases++;
          }
        }
      current = undefined;
      expect(cases).toBeGreaterThan(path === "the job over at its first ask" ? 20 : 80);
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
