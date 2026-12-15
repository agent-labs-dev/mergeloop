// What one stream holds in the heap, measured: run alone, in a child process with `--expose-gc`,
// by `sweeps/heap.test.ts`. It prints one line of JSON.
//
// `node --expose-gc --experimental-transform-types measure.ts <case> <count> <fragment chars>`:
// - case `channels`: the scan fed events each of a kind and path of its own, its name as long as a
//   channel's may be, its value a long fragment: past `MAX_CHANNELS`, the oldest are let go;
// - case `items`: the scan fed items each with a long id of its own and long fragments on every
//   channel an item has;
// - case `terminal`: the relay fed a stream that keeps sending `response.completed` after its end
//   (review 9, K4), each event `fragment` characters, measured while the stream is still open.
import * as Redacted from "effect/Redacted";
import type { Grant } from "../../src/grant.ts";
import { type Json, parse } from "../../src/json.ts";
import { type Call, relay } from "../../src/relay.ts";
import { MAX_CHANNEL_NAME, SecretScan } from "../../src/scan.ts";

const [kind = "channels", count = "1000", chars = "0"] = process.argv.slice(2);
const KEY = "sk-ant-api03-PLANTED0heap0Q7vX2mN9pL4kR8tY6wE1z";
// A ChatGPT access token is a long JWT: its forms make the widest windows.
const JWT = `eyJ${"x".repeat(2_000)}`;
const SECRETS = [KEY, JWT];
const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) throw new Error("run with --expose-gc");
const settle = () => {
  for (let i = 0; i < 4; i++) gc();
};

// The forms are worked out once a secret, for every stream: not this stream's.
const width = new SecretScan(SECRETS).width;
// Flat before the heap is first measured: a string built by `repeat` or `+` is flattened, a copy
// made, the first time it is read whole.
const flat = (s: string): string => JSON.parse(JSON.stringify(s));
const fill = flat("a".repeat(Math.max(Number(chars), width + 10)));
const jsonFill = flat(`${fill}\\u00`);

/** An event as the relay reads it: its text as written, and its value as parsed. */
const read = (v: Record<string, unknown>): [string, Json] => {
  const r = parse(new TextEncoder().encode(JSON.stringify(v)));
  if (!("value" in r)) throw new Error("not JSON");
  return [`event: ${v.type as string}\ndata: ${JSON.stringify(r.value)}\n\n`, r.value];
};

function* scanStream(): Generator<Record<string, unknown>> {
  if (kind === "channels") {
    // Each event a channel of its own, named as long as a channel's name is kept.
    for (let n = 0; n < Number(count); n++) {
      const name = `${n}_`.padEnd(MAX_CHANNEL_NAME, "k");
      yield { type: "novel", [name]: fill, json: jsonFill };
    }
    return;
  }
  const long = "i".repeat(1_000);
  for (let n = 0; n < Number(count); n++) {
    const id = `fc_${n}_${long}`;
    const at = { item_id: id, output_index: n };
    yield {
      type: "response.output_item.added",
      output_index: n,
      item: { id, type: "function_call", arguments: jsonFill },
    };
    yield { type: "response.function_call_arguments.delta", ...at, delta: jsonFill };
    yield { type: "response.output_text.delta", ...at, content_index: 0, delta: fill };
    yield { type: "response.output_item.done", output_index: n, item: { id, type: "x" } };
  }
}

/** The stream fed to `scan`; nothing of it is kept here once this returns. */
const feedScan = (scan: SecretScan) => {
  let fed = 0;
  for (const v of scanStream()) {
    const [text, value] = read(v);
    fed++;
    if (scan.holds(text, v.type as string, value)) return { fed, stopped: true };
  }
  return { fed, stopped: false };
};

const grant: Grant = {
  provider: "openai",
  model: "gpt-6.1-sol",
  credential: { kind: "apiKey", key: Redacted.make(KEY) },
};
let settles = 0;
const call: Call = {
  api: "responses",
  grant,
  token: "job_aGVhcC10ZXJtaW5hbC10b2tlbi1mb3ItdGhlLXRlc3Q",
  ledger: {
    settle: async () => {
      settles++;
    },
    cut: async () => {},
    answered: async () => {},
  },
  abort: () => {},
  endedByJob: () => false,
  writes: "none",
};

/**
 * A stream that keeps sending `response.completed`, each with a long text: read through the relay
 * event by event, its upstream left open, so what is held is what the relay keeps.
 */
const feedTerminal = async () => {
  const enc = new TextEncoder();
  const completed = (n: number) =>
    enc.encode(
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        sequence_number: n,
        response: {
          id: "resp_heap",
          status: "completed",
          output: [{ type: "message", content: [{ type: "output_text", text: fill }] }],
          usage: { input_tokens: 10, output_tokens: 5 },
        },
      })}\n\n`,
    );
  let n = 0;
  const upstream = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        if (n === 0)
          c.enqueue(enc.encode('event: response.created\ndata: {"type":"response.created"}\n\n'));
        // Left open past the last: the relay holds what it holds, and nothing is let go at an end.
        else if (n <= Number(count)) c.enqueue(completed(n));
        else return new Promise(() => {});
        n++;
      },
    },
    { highWaterMark: 0 },
  );
  const reader = (await relay(call, new Response(upstream, { status: 200 }))).body?.getReader();
  if (reader === undefined) throw new Error("no body");
  let fed = 0;
  while (fed < Number(count)) {
    const { done, value } = await reader.read();
    if (done) break;
    fed += new TextDecoder().decode(value).split("event: response.completed").length - 1;
  }
  return { fed, stopped: false, reader };
};

if (kind === "terminal") {
  // Once first, its stream let go: the code compiled for it is the process's, not this stream's.
  await (async () => {
    const warm = await feedTerminal();
    await warm.reader.cancel();
  })();
  settles = 0;
  settle();
  const before = process.memoryUsage().heapUsed;
  const { fed, reader } = await feedTerminal();
  settle();
  const after = process.memoryUsage().heapUsed;
  console.log(JSON.stringify({ kind, fed, settles, fragment: fill.length, heap: after - before }));
  await reader.cancel();
} else {
  // Once first, on a scan let go (in a frame of its own, so no register keeps it): the code
  // compiled for it is the process's, not this stream's.
  const warm = () => {
    feedScan(new SecretScan(SECRETS));
  };
  warm();
  settle();
  const before = process.memoryUsage().heapUsed;
  const scan = new SecretScan(SECRETS);
  const { fed, stopped } = feedScan(scan);
  settle();
  const after = process.memoryUsage().heapUsed;
  console.log(
    JSON.stringify({
      kind,
      fed,
      stopped,
      width,
      channels: scan.channelCount(),
      fragment: fill.length,
      heap: after - before,
    }),
  );
}
