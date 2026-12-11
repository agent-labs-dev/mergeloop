// A verify command, run from the repository's root: `job.rs`'s `run_command`. It runs under `sh`,
// in a process group of its own that is stopped once it ends, so nothing it started writes into
// the next command's tree. It is a step with a budget (`budget.ts`): its timeout, and the bytes it
// may print; one that runs past either did not pass, and is answered then whatever it started
// (`child.ts`). What it printed is kept as its tail: the last lines of its output and then its
// errors, at most `TAIL_BYTES` of them, with NUL and what is not UTF-8 as U+FFFD.
//
// Differs from the Rust on purpose: only the end of each stream is held as it comes, which is all
// the tail can need; a command that prints past `VERIFY_OUTPUT_MAX` fails; it inherits only the
// job program's allowlisted environment; and a result says what the command left running.
import { inherited } from "./agent/cli.ts";
import * as Budget from "./budget.ts";
import * as Child from "./child.ts";

export const VERIFY_TIMEOUT_MS = 600_000;
/** The most a verify command may print, on stdout and stderr together: past it, it fails. */
export const VERIFY_OUTPUT_MAX = 1024 * 1024 * 1024;
/** How much of the end of what a command printed a failure keeps: its last lines, and at most
 * this many bytes of them, as a line may be long. */
export const TAIL_LINES = 20;
export const TAIL_BYTES = 4_000;
/** The end of each stream held: more than the tail can need. */
const HELD = 64 * 1024;

export interface Ran {
  readonly passed: boolean;
  readonly timedOut: boolean;
  /** The shell could not find the command, or start it: exit 127 or 126. */
  readonly notRun: boolean;
  readonly tail: string;
  /** What it left running once it ended or was cut off. */
  readonly left: Child.Left;
}

/** Rust's `str::lines`: split at `\n`, one `\r` before it dropped, no line after a final one. */
const lines = (text: string): Array<string> => {
  if (text === "") return [];
  const all = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  return all.map((l, i) =>
    l.endsWith("\r") && (i < all.length - 1 || text.endsWith("\n")) ? l.slice(0, -1) : l,
  );
};

/** The last `TAIL_LINES` lines of `text`, cut to their last `TAIL_BYTES` at a character's start. */
export const tailOf = (text: string): string =>
  Child.lastBytes(lines(text).slice(-TAIL_LINES).join("\n"), TAIL_BYTES);

/** `bytes` in the largest unit it is a whole number of. */
export const size = (bytes: number): string => {
  for (const [unit, n] of [
    ["GiB", 1 << 30],
    ["MiB", 1 << 20],
    ["KiB", 1 << 10],
  ] as const)
    if (bytes >= n && bytes % n === 0) return `${bytes / n} ${unit}`;
  return `${bytes} bytes`;
};

export const run = async (
  dir: string,
  cmd: string,
  timeoutMs = VERIFY_TIMEOUT_MS,
  outputMax = VERIFY_OUTPUT_MAX,
): Promise<Ran> => {
  const out = Child.held(HELD);
  const err = Child.held(HELD);
  const ended = await Child.run({
    file: "sh",
    args: ["-c", cmd],
    cwd: dir,
    env: inherited(process.env),
    budget: Budget.of(cmd, { bytes: outputMax, entries: 0, ms: timeoutMs }),
    stdout: (chunk) => out.add(chunk),
    stderr: (chunk) => err.add(chunk),
  });
  if (ended._tag === "Unstarted") throw new Error(ended.message);
  if (ended._tag === "Cut")
    return {
      passed: false,
      timedOut: ended.why === "timeout",
      notRun: false,
      tail:
        ended.why === "timeout"
          ? `\`${cmd}\` timed out after ${timeoutMs / 1_000}s`
          : `\`${cmd}\` printed more than ${size(outputMax)}`,
      left: ended.left,
    };
  return {
    passed: ended.code === 0,
    timedOut: false,
    notRun: ended.code === 126 || ended.code === 127,
    tail: tailOf(out.text() + err.text()),
    left: ended.left,
  };
};
