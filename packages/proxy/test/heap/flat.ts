// Run in a child process with `--expose-gc`: the heap a scan holds after a stream of long values,
// each fed once. A tail cut from a long value without a copy keeps that whole value alive.
import { SecretScan } from "../../src/scan.ts";

const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) throw new Error("run with --expose-gc");
const settle = () => {
  for (let i = 0; i < 4; i++) gc();
};
const scan = new SecretScan(["sk-ant-api03-PLANTED0flat0Q7vX2mN9pL4kR8tY6wE1z"]);
settle();
const before = process.memoryUsage().heapUsed;
for (let i = 0; i < 40; i++) {
  // A fresh long value each time, in its own channel, so each window's tail is cut from it.
  const value = `${String(i).padStart(4, "0")}${"x".repeat(500_000)}`;
  scan.holds(`data: ${value}\n\n`, `kind${i}`, { [`field${i}`]: value });
}
settle();
const held = process.memoryUsage().heapUsed - before;
process.stdout.write(JSON.stringify({ held, channels: scan.channelCount() }));
