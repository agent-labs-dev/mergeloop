import * as Effect from "effect/Effect";
import { readBody, SMALL_CHUNK } from "../../src/Webhooks.ts";

const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) throw new Error("run with --expose-gc");
const count = 2048;
let chunks = 0;
let retained = 0;
const taken = { bytes: 0 };
const web = new Request("https://example.test/webhooks/github", {
  method: "POST",
  body: new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (chunks < count) {
          const size = chunks++ % 2 === 0 ? SMALL_CHUNK - 1 : SMALL_CHUNK;
          controller.enqueue(new Uint8Array(size));
        } else {
          gc();
          retained = process.memoryUsage().arrayBuffers - baseline;
          controller.close();
        }
      },
    },
    { highWaterMark: 0 },
  ),
  duplex: "half",
} as RequestInit);
gc();
const baseline = process.memoryUsage().arrayBuffers;
const body = await Effect.runPromise(readBody(web, undefined, { bytes: 0 }, taken));
process.stdout.write(`${JSON.stringify({ retained, bytes: taken.bytes, length: body.length })}\n`);
