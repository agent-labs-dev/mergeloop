// Runs a command that prints 200 MiB, and prints how much memory was live at most while it ran:
// garbage collected before each look, so what is counted is what is held. Run under
// `--expose-gc` and `--no-concurrent-array-buffer-sweeping`, by `command.test.ts`.
import * as Command from "../../src/command.ts";

const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) throw new Error("run with --expose-gc");
const live = () => {
  gc();
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
};
const before = live();
let most = 0;
const look = setInterval(() => {
  most = Math.max(most, live() - before);
}, 20);
const ran = await Command.run(
  process.argv[2] as string,
  "head -c 209715200 /dev/zero | tr '\\0' 'x'; echo; echo the end; exit 1",
);
clearInterval(look);
console.log(JSON.stringify({ most, tail: ran.tail.slice(-8) }));
