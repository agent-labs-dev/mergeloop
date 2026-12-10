// Run by `memory.test.ts` in a process of its own, under a small V8 heap: builds each of the six
// 25 MB deliveries as bytes, outside the heap, and reads it. Prints one JSON line a delivery.
import v8 from "node:v8";
import { readPayload } from "../../src/payload.ts";
import { shapes } from "./shapes.ts";

const gc = (globalThis as { gc?: () => void }).gc;
for (const s of shapes()) {
  gc?.();
  const before = v8.getHeapStatistics().used_heap_size;
  const p = readPayload(s.body);
  const kept = JSON.stringify(p ?? null).length;
  gc?.();
  const after = v8.getHeapStatistics().used_heap_size;
  process.stdout.write(
    `${JSON.stringify({
      name: s.name,
      bytes: s.body.length,
      items: s.items,
      json: p !== undefined,
      kept,
      retained: after - before,
      ref: p === undefined ? null : typeof p.ref === "string" ? p.ref.length : String(p.ref),
      touches: p?.configTouches ?? null,
    })}\n`,
  );
}
