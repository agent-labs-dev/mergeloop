// A child process the job program runs with bounds: a timeout and a bound on its output, which
// hold whatever the processes it starts do. It runs in a process group of its own, counted among
// those `Group.stopAll` kills, and stopped once it ends.
//
// What it reads: until it is cut, each chunk goes to the caller's callback, which says when to
// stop. From the instant it is cut (its timeout, or a callback saying stop), no callback is called
// again, and what each pipe gives is dropped: up to `DRAIN_MAX` while its group is stopped, then
// the pipe waits; once the group is gone, up to `DRAIN_MAX` more, past which only something
// outside its group can be writing, and the pipe is closed. A read takes at most `READ_MAX` bytes,
// so each pipe gives at most `2 * (DRAIN_MAX + READ_MAX)` once it is cut, whatever is written.
//
// Once cut, the call answers within a fixed time: its group is killed (waited for at most
// `Group.STOP_WAIT_MS`), its output is waited for at most `GRACE_MS` more, then its pipes are
// closed. A process outside its group that still holds its output, or a group that would not
// stop, is left behind, and the answer says so.
import { spawn } from "node:child_process";
import { keepable } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Group from "./agent/group.ts";

/** How long, once its group is stopped, its output may take to close before it is cut. */
export const GRACE_MS = 200;
/** Read from a pipe once the run is cut, so it can close: a pipe's buffer. */
export const DRAIN_MAX = 64 * 1024;
/** The most a read of a pipe takes: libuv's size for a stream's reads. */
export const READ_MAX = 64 * 1024;

export interface Options {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** What it reads on stdin: nothing, unless given. */
  readonly input?: string | Uint8Array;
  readonly timeoutMs: number;
  /** Takes each chunk of its stdout, and of its stderr: false once past a bound, which cuts it. */
  readonly stdout: (chunk: Buffer) => boolean;
  readonly stderr: (chunk: Buffer) => boolean;
}

/**
 * What it left running: nothing; a process outside its group that still held its output; or a
 * group that did not stop.
 */
export type Left = "none" | "held" | "group";

/** `read`: every byte read from its pipes; `before`: those read before it was cut, all taken. */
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
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(o.file, [...o.args], {
        cwd: o.cwd,
        env: { ...o.env },
        stdio: [o.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        detached: true,
      });
    } catch (e) {
      resolve({ _tag: "Unstarted", message: String(e) });
      return;
    }
    const group = Group.ledBy(child.pid ?? 0);
    if (Option.isSome(group)) Group.track(group.value);
    const stop = () => (Option.isSome(group) ? Group.stop(group.value) : Promise.resolve());
    const left = (held: boolean): Left =>
      Option.isSome(group) && Group.exists(group.value) ? "group" : held ? "held" : "none";
    const closed = new Promise<true>((done) => child.once("close", () => done(true)));
    let ending = false;
    let read = 0;
    let before = 0;
    /** Whether its group is gone: what a pipe gives after that is written from outside it. */
    let stopped = false;
    /** Whether a pipe was closed for that: then something outside still writes to it. */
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
      before = read;
      clearTimeout(timer);
      void (async () => {
        await stop();
        stopped = true;
        child.stdout?.resume();
        child.stderr?.resume();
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
    const timer = setTimeout(() => cut("timeout"), o.timeoutMs);
    /** Each chunk read: to its callback until cut; then dropped, as said above. */
    const reader = (stream: NodeJS.ReadableStream | null, take: (chunk: Buffer) => boolean) => {
      let whileStopping = 0;
      let after = 0;
      stream?.on("data", (chunk: Buffer) => {
        read += chunk.length;
        if (!ending) {
          if (!take(chunk)) cut("output");
          return;
        }
        if (!stopped) {
          whileStopping += chunk.length;
          if (whileStopping >= DRAIN_MAX) stream.pause();
          return;
        }
        after += chunk.length;
        if (after >= DRAIN_MAX && !flooded) {
          flooded = true;
          pipes();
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
    child.on("exit", () => void stop());
    // Its answer waits for its group to be gone, so nothing it started outlives the call.
    child.on("close", (code, signal) => {
      if (ending) return;
      ending = true;
      void stop().then(() => finish({ _tag: "Exited", code, signal, left: left(false), read }));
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
 * The end of a stream, held as it comes, at most twice `max` bytes: its text is the last `max`
 * UTF-8 bytes of it decoded as the Rust's `String::from_utf8_lossy` does, with NUL as U+FFFD.
 * What is cut from its start never reaches them: it keeps more than `max` bytes, and none decodes
 * to fewer bytes than it was.
 */
export const held = (max: number) => {
  let bytes = Buffer.alloc(0);
  return {
    add: (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length > max * 2) bytes = bytes.subarray(bytes.length - max - 4);
    },
    size: () => bytes.length,
    text: () => lastBytes(keepable(bytes.toString("utf8")), max),
  };
};
