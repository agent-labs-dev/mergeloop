// Reads one of the test's 2 MiB hostile inputs as a handed-back file is read, in a process whose heap
// the test bounds, and says in MiB what the heap holds after, the value still alive.
import * as Json from "../../src/json.ts";

const MiB = 1 << 20;
const input = process.argv[2];
const text =
  input === "string"
    ? `{"s":"${"a".repeat(2 * MiB - 10)}"}`
    : input === "array"
      ? `[${"0,".repeat(MiB - 1)}0]`
      : input === "dupes"
        ? `{${'"a":0,'.repeat(Math.floor((2 * MiB) / 6) - 1)}"a":0}`
        : `[${'"aaaaaaaaaaaaaa",'.repeat(Math.floor((2 * MiB) / 17) - 1)}"a"]`;
const read = Json.read(text, { depth: 127, stringMax: 16_384, noNul: true });
(globalThis as { gc?: () => void }).gc?.();
const held = process.memoryUsage().heapUsed / MiB;
process.stdout.write(JSON.stringify({ held: Math.round(held), read: read._tag }));
