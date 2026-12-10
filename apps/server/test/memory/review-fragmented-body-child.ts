import * as Effect from "effect/Effect";
import { Refused, readBody } from "../../src/Webhooks.ts";

const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) throw new Error("run with --expose-gc");
gc();
const baseline = process.memoryUsage().heapUsed;
const count = 1_000_000;
let chunks = 0;
let retained = 0;
const inFlight = { bytes: 0 };
const taken = { bytes: 0 };
const sample = () => {
  gc();
  retained = Math.max(retained, process.memoryUsage().heapUsed - baseline);
};
const web = new Request("https://example.test/webhooks/github", {
  method: "POST",
  body: new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (chunks++ < count) {
          controller.enqueue(Uint8Array.of(0x20));
        } else {
          sample();
          controller.close();
        }
      },
      cancel: sample,
    },
    { highWaterMark: 0 },
  ),
  duplex: "half",
} as RequestInit);
const started = performance.now();
const result = await Effect.runPromise(Effect.result(readBody(web, undefined, inFlight, taken)));
if (
  result._tag === "Failure" &&
  !(result.failure instanceof Refused && result.failure.status === 503)
) {
  throw result.failure;
}
process.stdout.write(
  `${JSON.stringify({ retained, bytes: taken.bytes, elapsedMs: performance.now() - started })}\n`,
);
