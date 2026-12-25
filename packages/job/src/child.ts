// A child process the job program runs with bounds: a budget (`budget.ts`) of time and of bytes
// read from its output, which holds whatever the processes it starts do. It runs in a process
// group of its own, counted among those `Group.stopAll` kills, and stopped once it ends.
//
// What it reads: until it is cut, each chunk is spent from its budget and goes to the caller's
// callback; a chunk past the budget's bytes, or its time running out, cuts it, and that chunk is
// not taken. A callback that spends the budget itself (its entries) cuts it as it returns. From the instant it is cut, its group is killed, no callback is called again, and
// what each pipe gives is dropped, still spent. A pipe that gives `DRAIN_MAX` bytes once cut is
// closed then: past what its killed group can have left in it, only something outside the group
// is writing. A read takes at most `READ_MAX` bytes, so each pipe gives fewer than
// `DRAIN_MAX + READ_MAX` bytes once cut, whatever is written and however it is cut into writes.
//
// Once cut, the call answers within a fixed time: its group is killed (waited for at most
// `Group.STOP_WAIT_MS`), its output is waited for at most `GRACE_MS` more, then its pipes are
// closed. What it says is left behind is what it has evidence of: a group of which a process can
// still run; or a pipe that gives `DRAIN_MAX` once cut, or does not end within `GRACE_MS` once its
// group is gone.
import type { ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Readable } from "node:stream";
import { keepable } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Group from "./agent/group.ts";
import * as Budget from "./budget.ts";

/** How long, once its group is stopped, its output may take to close before it is cut. */
export const GRACE_MS = 200;
/**
 * The most its group can have left unread in a pipe as it is killed, as the kernel bounds it. Node
 * gives a child a Unix socket for a pipe, which holds what its send buffer does, and its writer may
 * grow that buffer: on Linux to twice `net.core.wmem_max`, with a write that ends past it by less
 * than as much again; on macOS, below `kern.ipc.maxsockbuf`, 8 MiB unless set otherwise.
 */
const leftInPipe = (): number => {
  if (process.platform !== "linux") return 8 * 1024 * 1024;
  let max = 212_992;
  try {
    max = Number(readFileSync("/proc/sys/net/core/wmem_max", "utf8").trim()) || max;
  } catch {
    // The kernel's default.
  }
  return 4 * max;
};
/** The most a read of a pipe takes: libuv's size for a stream's reads. */
export const READ_MAX = 64 * 1024;
/**
 * What a pipe may give once the run is cut, before it is closed: past what its group, killed as it
 * is cut, can have left in it, and a read Node made before the cut.
 */
export const DRAIN_MAX = leftInPipe() + READ_MAX;

export interface Options {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** What it reads on stdin: nothing, unless given. */
  readonly input?: string | Uint8Array;
  /** Its time, and the bytes it may give before it is cut: spent by every byte read. */
  readonly budget: Budget.Budget;
  /** Takes each chunk of its stdout, and of its stderr, within its budget. */
  readonly stdout: (chunk: Buffer) => void;
  readonly stderr: (chunk: Buffer) => void;
}

/**
 * What it left running: nothing; a process outside its group that still held its output; or a
 * group that did not stop.
 */
export type Left = "none" | "held" | "group";

/**
 * `read`: every byte read from its pipes; `before`: those taken before it was cut, never past its
 * budget. A cut is a timeout when its time ran out, and output when its bytes did.
 */
export type Ended =
  | {
      readonly _tag: "Exited";
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly left: Left;
      readonly read: number;
    }
  | {
      readonly _tag: "Cut";
      readonly why: "timeout" | "output";
      readonly left: Left;
      readonly read: number;
      readonly before: number;
    }
  | { readonly _tag: "Unstarted"; readonly message: string };

/** What a failure says of what it left running, after its own message: nothing when nothing. */
export const leftSaid = (left: Left): string =>
  left === "held"
    ? "; something it started still held its output, and is left running"
    : left === "group"
      ? "; its process group did not stop, and is left running"
      : "";

export const run = (o: Options): Promise<Ended> =>
  new Promise((resolve) => {
    // A step already past its budget starts nothing.
    const spent = Budget.past(o.budget);
    if (spent !== undefined) {
      const why = spent === "time" ? "timeout" : "output";
      resolve({ _tag: "Cut", why, left: "none", read: 0, before: 0 });
      return;
    }
    let child: ChildProcess;
    let group: Option.Option<Group.Group>;
    let exited: Promise<Group.Exit>;
    try {
      ({ child, group, exited } = Group.spawn(o.file, o.args, {
        cwd: o.cwd,
        env: o.env,
        stdin: o.input === undefined ? "ignore" : "pipe",
      }));
    } catch (e) {
      resolve({ _tag: "Unstarted", message: (e as Error).message });
      return;
    }
    if (Option.isSome(group)) Group.track(group.value);
    /** Stops its group once: every path that asks again waits on the one stop. */
    let stopping: Promise<void> | undefined;
    const stop = () =>
      (stopping ??= Option.isSome(group) ? Group.stop(group.value) : Promise.resolve());
    const left = (held: boolean): Left =>
      Option.isSome(group) && Group.alive(group.value) ? "group" : held ? "held" : "none";
    const closed = new Promise<true>((done) => child.once("close", () => done(true)));
    let ending = false;
    let read = 0;
    let taken = 0;
    let before = 0;
    /** Whether a pipe gave `DRAIN_MAX` once cut: then something outside its group writes to it. */
    let flooded = false;
    const pipes = () => {
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const finish = (ended: Ended) => {
      clearTimeout(timer);
      if (Option.isSome(group)) Group.untrack(group.value);
      resolve(ended);
    };
    const cut = (why: "timeout" | "output") => {
      if (ending) return;
      ending = true;
      before = taken;
      clearTimeout(timer);
      void (async () => {
        await stop();
        let grace: ReturnType<typeof setTimeout> | undefined;
        const held = !(await Promise.race([
          closed,
          new Promise<false>((done) => {
            grace = setTimeout(() => done(false), GRACE_MS);
          }),
        ]));
        clearTimeout(grace);
        pipes();
        finish({ _tag: "Cut", why, left: left(held || flooded), read, before });
      })();
    };
    const timer = setTimeout(() => cut("timeout"), Budget.msLeft(o.budget));
    /** Each chunk read: spent, and to its callback until cut; then dropped, as said above. */
    const reader = (stream: Readable | null, take: (chunk: Buffer) => void) => {
      let after = 0;
      stream?.on("data", (chunk: Buffer) => {
        read += chunk.length;
        const past = Budget.spend(o.budget, chunk.length);
        if (!ending) {
          if (past === undefined) {
            taken += chunk.length;
            take(chunk);
            // What the caller spent of the budget as it took the chunk (its entries) cuts it now,
            // not at the next chunk.
            const spent = Budget.past(o.budget);
            if (spent !== undefined) cut(spent === "time" ? "timeout" : "output");
            return;
          }
          // Past its budget: not taken, and the first of what the pipe gives once cut.
          cut(past === "time" ? "timeout" : "output");
        }
        after += chunk.length;
        if (after >= DRAIN_MAX && !stream.destroyed) {
          flooded = true;
          stream.destroy();
        }
      });
    };
    reader(child.stdout, o.stdout);
    reader(child.stderr, o.stderr);
    if (o.input !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => {
        // It may exit before it reads it all; its status says what happened.
      });
      child.stdin.end(o.input);
    }
    child.on("error", (e) => {
      if (ending) return;
      ending = true;
      finish({ _tag: "Unstarted", message: e.message });
    });
    // What it left running in its group stops with it: a process that holds its output open
    // would otherwise keep it from ending.
    void exited.then(() => stop());
    // Its answer waits for its group to be gone, so nothing it started outlives the call.
    child.on("close", () => {
      if (ending) return;
      ending = true;
      // Checked after its last work: one that ran out of time as it exited is cut, not answered.
      const spent = Budget.past(o.budget);
      void Promise.all([exited, stop()]).then(([{ code, signal }]) =>
        finish(
          spent === undefined
            ? { _tag: "Exited", code, signal, left: left(false), read }
            : {
                _tag: "Cut",
                why: spent === "time" ? "timeout" : "output",
                left: left(false),
                read,
                before: taken,
              },
        ),
      );
    });
  });

/** `text` cut to its last `max` UTF-8 bytes, at a character's start. */
export const lastBytes = (text: string, max: number): string => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return text;
  let cut = bytes.length - max;
  // Past the continuation bytes of a character cut in two.
  while (cut < bytes.length && ((bytes[cut] as number) & 0xc0) === 0x80) cut++;
  return bytes.subarray(cut).toString("utf8");
};

/**
 * The end of a stream, held as it comes: what is kept is at least `max` + 4 bytes, once that many
 * came, and fewer than twice that, with the oldest chunk kept while the rest are short of it; no
 * buffer of more than 8 KiB beyond them is held. Each chunk costs its own length. Its text is the last `max` UTF-8 bytes of it decoded as the
 * Rust's `String::from_utf8_lossy` does, with NUL as U+FFFD. What is cut from its start never
 * reaches them: it keeps more than `max` bytes, and none decodes to fewer bytes than it was.
 */
const EMPTY = Buffer.alloc(0);
/** How much more than its bytes a chunk's buffer may be before the chunk is copied out of it. */
const SLAB_SLACK = 8 * 1024;

export const held = (max: number) => {
  const keep = max + 4;
  let chunks: Array<Buffer> = [];
  /** Where the chunks still held start. */
  let first = 0;
  let size = 0;
  return {
    add: (chunk: Buffer) => {
      if (chunk.length === 0) return;
      // A chunk larger than what is kept is kept by its end, copied, so nothing holds the rest; a
      // view into a far larger buffer is copied too, so that buffer is not held for it.
      const c =
        chunk.length > keep
          ? Buffer.from(chunk.subarray(chunk.length - keep))
          : chunk.buffer.byteLength - chunk.length > SLAB_SLACK
            ? Buffer.from(chunk)
            : chunk;
      chunks.push(c);
      size += c.length;
      while (size - (chunks[first] as Buffer).length >= keep) {
        size -= (chunks[first] as Buffer).length;
        // Let go of at once: only its slot stays, until the slots are compacted.
        chunks[first] = EMPTY;
        first++;
      }
      if (first * 2 > chunks.length) {
        chunks = chunks.slice(first);
        first = 0;
      }
    },
    size: () => size,
    text: () => lastBytes(keepable(Buffer.concat(chunks.slice(first), size).toString("utf8")), max),
  };
};
