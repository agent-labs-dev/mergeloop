// A child process the job program runs with bounds: a timeout and a bound on its output, which
// hold whatever the processes it starts do. It runs in a process group of its own, counted among
// those `Group.stopAll` kills, and stopped once it ends.
//
// Once a bound is reached, the call answers within a fixed time: its group is killed (waited for
// at most `Group.STOP_WAIT_MS`), its output is waited for at most `GRACE_MS` more, then its pipes
// are cut. A process outside its group that still holds its output, or a group that would not
// stop, is left behind, and the answer says so.
import { spawn } from "node:child_process";
import { keepable } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Group from "./agent/group.ts";

/** How long, once its group is stopped, its output may take to close before it is cut. */
export const GRACE_MS = 200;

export interface Options {
  readonly file: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** What it reads on stdin: nothing, unless given. */
  readonly input?: string | Uint8Array;
  readonly timeoutMs: number;
  /** Takes each chunk of its stdout: false once past its bound, which cuts it off. */
  readonly stdout: (chunk: Buffer) => boolean;
  readonly stderr: (chunk: Buffer) => void;
}

/**
 * What it left running: nothing; a process outside its group that still held its output; or a
 * group that did not stop.
 */
export type Left = "none" | "held" | "group";

export type Ended =
  | {
      readonly _tag: "Exited";
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly left: Left;
    }
  | { readonly _tag: "Cut"; readonly why: "timeout" | "output"; readonly left: Left }
  | { readonly _tag: "Unstarted"; readonly message: string };

/** What a failure says of what it left running, after its own message: nothing when nothing. */
export const leftSaid = (left: Left): string =>
  left === "held"
    ? "; something it started still held its output, and is left running"
    : left === "group"
      ? "; its process group did not stop, and is left running"
      : "";

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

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
    const finish = (ended: Ended) => {
      clearTimeout(timer);
      if (Option.isSome(group)) Group.untrack(group.value);
      resolve(ended);
    };
    const cut = (why: "timeout" | "output") => {
      if (ending) return;
      ending = true;
      clearTimeout(timer);
      void (async () => {
        await stop();
        const held = !(await Promise.race([closed, sleep(GRACE_MS).then(() => false)]));
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish({ _tag: "Cut", why, left: left(held) });
      })();
    };
    const timer = setTimeout(() => cut("timeout"), o.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (!o.stdout(chunk)) cut("output");
    });
    child.stderr?.on("data", o.stderr);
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
      void stop().then(() => finish({ _tag: "Exited", code, signal, left: left(false) }));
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
