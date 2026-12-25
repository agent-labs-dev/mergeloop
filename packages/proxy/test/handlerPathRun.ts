// One call down each way the handler goes (`PATHS`), for `sweeps/handlerPaths.test.ts` (every
// trigger at every turn) and `heap/handlerGates.ts` (the memory retained at every await): the
// harness's ports logged, each port call a gate a run may be paused at (`Gates`).
import { Bodies, JOB_BODIES } from "../src/bodies.ts";
import { UPSTREAMS } from "../src/grant.ts";
import { handle, MAX_BODY, type ModelProxy } from "../src/handler.ts";
import { CAPS, memoryRecord, mintToken } from "../src/job.ts";
import { MAX_ERROR } from "../src/reduce.ts";
import { T0, TestClock } from "./clock.ts";
import {
  access,
  answerOf,
  BODY,
  bodyOf,
  credential,
  ERROR_FRAME,
  eventsOf,
  fire,
  HEADERS,
  MODEL,
  recorder,
  shapes,
  type Trigger,
  turns,
  type Writes,
} from "./handlerHarness.ts";
import { type Captured, text } from "./upstream.ts";

export const PATHS = [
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
export type Path = (typeof PATHS)[number];
/** The paths on which a call is sent: there the record's end writes go each way. */
export const SENT: ReadonlySet<Path> = new Set([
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
export const ANSWERED: ReadonlyMap<Path, number> = new Map([
  ["the job over at its first ask", 400],
  ["a body longer than its length", 400],
  ["an error past MAX_ERROR", 500],
  ["a 204", 502],
]);

/**
 * Where a run may be paused: each port call, by its name in the log, before the port is asked;
 * `counted` is what `Bodies` counts for this call then (another body's room taken by the path set
 * aside).
 */
export type Gate = (
  name: string,
  counted: () => number,
  /** The run's trigger, come now. */
  now: () => void,
) => Promise<void> | undefined;

export interface Options {
  /**
   * A body of `BIG` bytes and some, made only as the handler reads it, so the run keeps none of
   * it: one copy more than is counted is three times the room a measurement leaves the runtime.
   */
  readonly big?: boolean;
  readonly gate?: Gate;
  /** The trigger's microtask loop: off when a run is paused to measure it. */
  readonly ticking?: boolean;
}

/** A body for `model` as large as `big` says: made anew each time, kept by no one. */
/** The large body's text, in bytes: three times a measurement's room for the runtime (1 MiB). */
export const BIG = 3 * 1024 * 1024;

/** Each large body's length, by model: worked out once, as making one is most of a run. */
const lengths = new Map<string, number>();
const lengthOf = (model: string) => {
  let n = lengths.get(model);
  if (n === undefined) {
    n = made(model, true).length;
    lengths.set(model, n);
  }
  return n;
};

const made = (model: string, big: boolean): Uint8Array =>
  big
    ? text(
        JSON.stringify({
          model,
          max_tokens: 1024,
          stream: true,
          messages: [{ role: "user", content: "x".repeat(BIG) }],
          thinking: { type: "adaptive" },
          output_config: { effort: "high" },
        }),
      )
    : bodyOf(model);

export const run = async (
  streamed: Captured,
  path: Path,
  trigger: Trigger,
  writes: Writes,
  at: number | undefined,
  options: Options = {},
) => {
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
  const bodies = new Bodies(undefined, undefined, clock.now);
  // The job's own room taken by another body, given back once this one waits for its turn.
  let taken =
    path === "the body's room waited for" ? await bodies.acquire("job-a", JOB_BODIES) : undefined;
  const giveBack = () => {
    taken?.release();
    taken = undefined;
  };
  /** What `Bodies` counts for this call: the other body's room set aside. */
  const counted = () => bodies.used - (taken === undefined ? 0 : JOB_BODIES);
  const gate = (name: string) => options.gate?.(name, counted, come);
  const { recorded, port, inFlight } = recorder(record, writes, log, gate);
  let upstreamSignal: AbortSignal | undefined;
  let whole = false;
  let erred = false;
  const half = (b: Uint8Array) => [b.slice(0, b.length >> 1), b.slice(b.length >> 1)];
  const sse = (status: number, chunks: ReadonlyArray<Uint8Array>, slow = 1) =>
    new Response(
      answerOf(
        log,
        chunks,
        slow,
        false,
        () => {
          whole = true;
        },
        gate,
      ),
      { status, headers: { "content-type": "text/event-stream" } },
    );
  const bodyMs = 5_000;
  const proxy: ModelProxy = {
    job: "job-a",
    record: recorded,
    credential: port("credential", async () => (path === "no credential" ? null : credential)),
    shapes,
    upstreams: UPSTREAMS,
    bodies: {
      acquire: async (job: string, n: number, signal?: AbortSignal) => {
        log.push("bodies.acquire");
        await gate("bodies.acquire");
        const held = bodies.acquire(job, n, signal);
        if (taken !== undefined) void turns(3).then(giveBack);
        return held;
      },
    } as unknown as Bodies,
    waitUntil: () => {},
    clock: {
      ...clock,
      sleep: async (ms, signal) => {
        log.push("clock.sleep");
        await gate("clock.sleep");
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
      await gate("fetch");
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
  /** The trigger, come now. */
  function come() {
    const aborted = upstreamSignal?.aborted;
    if (trigger === "hang-up") hungUp = log.length;
    fire(trigger, leaving, clock, memory);
    // A call sent whose provider's call the hang-up did not abort: its answer was the CLI's.
    handedOff = aborted !== undefined && (aborted || upstreamSignal?.aborted === false);
  }
  let ticks = 0;
  let done = false;
  const ticking = (async () => {
    while (!done && options.ticking !== false) {
      if (ticks === at) come();
      ticks++;
      await Promise.resolve();
    }
  })();
  const model = path === "a body refused" ? "claude-other-model" : MODEL;
  const big = options.big === true;
  const length = big ? lengthOf(model) : (path === "a body refused" ? bodyOf(model) : BODY).length;
  // The upload, made as it is first read: this run keeps none of it.
  let pulled = false;
  const upload = new ReadableStream<Uint8Array>(
    {
      async pull(c) {
        log.push("body.read");
        await gate("body.read");
        if (pulled) c.close();
        else {
          pulled = true;
          c.enqueue(big ? made(model, true) : path === "a body refused" ? bodyOf(model) : BODY);
        }
      },
    },
    { highWaterMark: 0 },
  );
  const headers: Record<string, string> = {
    ...HEADERS,
    "content-length": String(length),
    "x-api-key": path === "the token refused" ? mintToken() : (HEADERS["x-api-key"] as string),
  };
  if (path === "a front refusal") headers["x-unrecorded"] = "1";
  if (path === "no length (411)") delete headers["content-length"];
  if (path === "a length that is no number (400)") headers["content-length"] = "12x";
  if (path === "a length too long (413)") headers["content-length"] = String(MAX_BODY + 1);
  // More bytes than it states: the read stops at the first past the length.
  if (path === "a body longer than its length") headers["content-length"] = String(length - 1);
  // A body that never comes: its read's time runs out, moved on as the read begins.
  const stalled = new ReadableStream<Uint8Array>(
    {
      async pull() {
        log.push("body.read");
        await gate("body.read");
        clock.advance(bodyMs);
        return new Promise<void>(() => {});
      },
    },
    { highWaterMark: 0 },
  );
  const request = new Request("http://proxy/anthropic/v1/messages?beta=true", {
    method: "POST",
    headers,
    body: path === "the body's read timing out" ? stalled : upload,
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
  giveBack();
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
