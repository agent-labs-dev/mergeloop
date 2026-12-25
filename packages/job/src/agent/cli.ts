// Runs an agent CLI that prints one JSON event a line, and keeps every line as its transcript:
// `crates/resolver/src/cli.rs`. Node has hazards the Rust has not, each handled here:
// - output is streamed, never buffered whole: a line past `LINE_MAX` is cut, stderr keeps only
//   its last `STDERR_MAX` bytes, NUL as U+FFFD, and the CLI's output waits while the transcript is
//   behind;
// - what it prints is read to `OUTPUT_MAX` bytes, and the transcript written to `OUTPUT_MAX` bytes
//   as they are encoded, whatever the bytes it printed were: past either, the run fails;
// - the prompt goes on stdin, never on argv, where one argument is bounded by the kernel
//   (`MAX_ARG_STRLEN`, 128 KiB on Linux) and a longer prompt could not start the CLI at all;
// - the CLI runs in a process group of its own, which is stopped however the run ends, so
//   nothing it started outlives it or holds its output open past `DRAIN_MS`.
import type { ChildProcess } from "node:child_process";
import { closeSync, createWriteStream, mkdirSync, openSync } from "node:fs";
import { constants } from "node:os";
import { dirname } from "node:path";
import { finished, type Readable, type Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import * as Option from "effect/Option";
import { held } from "../child.ts";
import * as Group from "./group.ts";

/** How a CLI is started. */
export interface Spawn {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  /** What it reads on stdin, the prompt: nothing, unless given. */
  readonly input?: string;
}

/** How a CLI run ended, once it started. */
export type Ended =
  /** It exited by itself: its status as Rust's `ExitStatus` prints it, and its stderr's end. */
  | { readonly _tag: "Exited"; readonly status: string; readonly stderr: string }
  /** The run stopped it, as it does once it went over its turns. Why. */
  | { readonly _tag: "OverTurns"; readonly why: string }
  /** It ran out of time. Says so. */
  | { readonly _tag: "TimedOut"; readonly why: string }
  /** The run stopped it, as it printed past `OUTPUT_MAX`. Says so. */
  | { readonly _tag: "Failed"; readonly why: string };

/** How long the output of a CLI that exited is still read: what it left running may hold it. */
export const DRAIN_MS = 2_000;
/** The longest line read as an event; the rest of a longer one is dropped. */
export const LINE_MAX = 16 * 1024 * 1024;
/** The most of stderr kept, in bytes: its end. */
export const STDERR_MAX = 64 * 1024;
/** The most a CLI may print, stdout and stderr together, in bytes. */
export const OUTPUT_MAX = 64 * 1024 * 1024;

/**
 * `NO_PROXY` and `no_proxy` with `url`'s host added after what `env` has, so the CLI calls it
 * around the job's egress proxy. Nothing for a URL that does not parse.
 */
export const bypassProxy = (
  env: Readonly<Record<string, string | undefined>>,
  url: string,
): Record<string, string> => {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return {};
  }
  if (host === "") return {};
  const hosts = env.NO_PROXY ?? env.no_proxy;
  const all = hosts !== undefined && hosts !== "" ? `${hosts},${host}` : host;
  return { NO_PROXY: all, no_proxy: all };
};

/**
 * What a CLI inherits of the job program's environment. A name is here when it is one of:
 * - what the job's image sets for its tools: the home, the toolchains, the CA bundle the
 *   platform's TLS intercept needs;
 * - what git or a package manager reads for where it keeps things or who commits: git's identity,
 *   dates and prompt, the XDG homes, the package managers' caches and homes;
 * - a process's basics (user, shell, locale, time zone, temporary directory);
 *
 * and it can never hold a secret: no token, no URL (a proxy URL may carry a password), no git
 * config (`GIT_CONFIG_*` can set a header). Whatever else the job program holds stays with it.
 * No proxy variable is needed: the job's sandbox reaches the outside through the platform's
 * intercept of its HTTP(S) requests by host, which no variable routes.
 */
export const INHERITED = [
  // A process's basics.
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "TERM",
  // The CA bundle.
  "NODE_EXTRA_CA_CERTS",
  "NODE_USE_SYSTEM_CA",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "PIP_CERT",
  "CARGO_HTTP_CAINFO",
  "GIT_SSL_CAINFO",
  "CURL_CA_BUNDLE",
  "UV_NATIVE_TLS",
  // Git: who commits, when (fixed times make two runs' commits the same), and never a prompt.
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_AUTHOR_DATE",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_COMMITTER_DATE",
  "GIT_TERMINAL_PROMPT",
  // Where tools keep their config, caches and data.
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  // The toolchains and package managers.
  "RUSTUP_HOME",
  "CARGO_HOME",
  "CARGO_TARGET_DIR",
  "GOPATH",
  "GOROOT",
  "GOCACHE",
  "GOMODCACHE",
  "PNPM_HOME",
  "COREPACK_HOME",
  "NPM_CONFIG_CACHE",
  "YARN_CACHE_FOLDER",
  "BUN_INSTALL",
  "PIP_CACHE_DIR",
  "UV_CACHE_DIR",
  // Hosts only; the driver adds the model's.
  "NO_PROXY",
  "no_proxy",
] as const;

/** The variables of `env` a CLI inherits. */
export const inherited = (
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> => {
  const kept: Record<string, string> = {};
  for (const name of INHERITED) {
    const value = env[name];
    if (value !== undefined) kept[name] = value;
  }
  return kept;
};

/** A time as Rust's `Duration` prints itself in a message. */
export const duration = (ms: number): string =>
  ms === 0 ? "0ns" : ms < 1_000 ? `${ms}ms` : `${ms / 1_000}s`;

const statusOf = (code: number | null, signal: NodeJS.Signals | null): string => {
  if (signal === null) return `exit status: ${code}`;
  // A signal the platform has no name for is `SIG<n>` (`Group.signalName`): Rust prints its number.
  const n = constants.signals[signal];
  return n === undefined ? `signal: ${signal.slice(3)}` : `signal: ${n} (${signal})`;
};

/** Kills every group the job program still has: `Group.stopAll`. */
export const stopAll = Group.stopAll;

/** What the C library says of each error a spawn may meet: the same on Linux and macOS. */
const STRERROR: Readonly<Record<string, string>> = {
  ENOENT: "No such file or directory",
  E2BIG: "Argument list too long",
  ENOEXEC: "Exec format error",
  ENOMEM: "Cannot allocate memory",
  EACCES: "Permission denied",
  ENOTDIR: "Not a directory",
  EISDIR: "Is a directory",
  ETXTBSY: "Text file busy",
};

/** An error of the system as Rust's `io::Error` prints it; Node's own words for any other. */
export const osError = (e: NodeJS.ErrnoException): string => {
  const said = e.code === undefined ? undefined : STRERROR[e.code];
  const errno =
    e.code === undefined ? undefined : constants.errno[e.code as keyof typeof constants.errno];
  return said === undefined || errno === undefined ? e.message : `${said} (os error ${errno})`;
};

/**
 * Runs `spawned`, handing each JSON event to `onEvent`, which stops the run by naming why, and
 * writing every line to `transcript` (a path, or a stream). An error when the CLI could not start
 * or its transcript could not be written; otherwise how it ended. Either way, only once its whole
 * group is stopped.
 */
/** The points in a run where anything it calls back may throw. */
export type Point =
  | "stdout"
  | "stderr"
  | "stdout end"
  | "exit"
  | "spawn error"
  | "transcript write"
  | "transcript error"
  | "transcript drain"
  | "timeout"
  | "drain wait"
  | "event handler"
  | "the cut";

/**
 * A fault a test throws at a named point, given how many times that point was reached in the run
 * and whether its CLI has exited. Nothing in production sets it.
 */
export const faults: { at?: (point: Point, n: number, exited: boolean) => void } = {};

export const stream = (
  spawned: Spawn,
  name: string,
  timeoutMs: number,
  transcript: string | Writable,
  onEvent: (event: unknown) => string | undefined,
): Promise<Ended> =>
  new Promise<Ended>((resolve, reject) => {
    let fd: number | undefined;
    try {
      // A path is opened before the CLI starts: a transcript that cannot be opened fails the run
      // with nothing started, whatever the CLI would have done.
      if (typeof transcript === "string") {
        mkdirSync(dirname(transcript), { recursive: true });
        fd = openSync(transcript, "w");
      }
    } catch (e) {
      reject(new Error(`write the transcript: ${(e as Error).message}`));
      return;
    }
    let started: ReturnType<typeof Group.spawn>;
    try {
      started = Group.spawn(spawned.command, spawned.args, {
        cwd: spawned.cwd,
        env: spawned.env,
        stdin: spawned.input === undefined ? "ignore" : "pipe",
      });
    } catch (e) {
      // Nothing started: the transcript opened for it is closed before the run fails.
      if (fd !== undefined) closeSync(fd);
      reject(new Error(`spawn ${name}: ${osError(e as NodeJS.ErrnoException)}`));
      return;
    }
    const out: Writable =
      typeof transcript === "string"
        ? createWriteStream(transcript, { fd: fd as number })
        : transcript;
    const child = started.child as ChildProcess & { stdout: Readable; stderr: Readable };
    if (spawned.input !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => {
        // It may exit before it reads it all; how it ended says what happened.
      });
      child.stdin.end(spawned.input);
    }
    const group = started.group;
    if (Option.isSome(group)) Group.track(group.value);
    const err = held(STDERR_MAX);
    let pending = "";
    let overlong = false;
    let settled = false;
    let ending = false;
    let paused = false;
    let status: string | undefined;
    const timers: Array<NodeJS.Timeout> = [];

    /** The transcript's first failure, whenever it comes: the run is not over until it is written. */
    let unwritten: Error | undefined;
    let exited = false;
    const reached = new Map<Point, number>();
    /** A point reached: where a test's fault is thrown. */
    const at = (point: Point) => {
      const n = (reached.get(point) ?? 0) + 1;
      reached.set(point, n);
      faults.at?.(point, n, exited);
    };
    /** Errors this run made of a failure, which are passed on as they are, not said again. */
    const said = new WeakSet<Error>();
    const failed = (point: Point, e: unknown) => {
      if (e instanceof Error && said.has(e)) return e;
      const made = new Error(
        `${name}: ${point} failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      said.add(made);
      return made;
    };
    /**
     * Every callback the run is given or sets up runs through this: whatever it throws fails the
     * run, through `finish`, naming where. Nothing escapes as an uncaught exception, and nothing
     * runs once the run has settled.
     */
    const guard =
      <A extends Array<unknown>>(point: Point, f: (...a: A) => void) =>
      (...a: A) => {
        // Once the run has settled, nothing of it runs: a wait it began may still end.
        if (settled) return;
        try {
          at(point);
          f(...a);
        } catch (e) {
          finish(failed(point, e));
        }
      };
    /**
     * Ends the run once: its group stopped, then its transcript written, flushed and closed, then
     * the promise settled, whatever throws on the way: a step that throws is said, and the rest
     * still run.
     */
    const finish = (ended: Ended | Error) => {
      if (settled) return;
      settled = true;
      let first = ended;
      const fault = (point: Point, e: unknown) => {
        if (!(first instanceof Error)) first = failed(point, e);
      };
      for (const t of timers) clearTimeout(t);
      try {
        at("the cut");
      } catch (e) {
        fault("the cut", e);
      }
      child.stdout.destroy();
      child.stderr.destroy();
      void (async () => {
        try {
          if (Option.isSome(group)) {
            await Group.stop(group.value);
            Group.untrack(group.value);
          }
        } catch (e) {
          fault("the cut", e);
        }
        try {
          // Written, flushed and closed before the run says how it ended. A failure on the way
          // reaches `out.on("error")` first.
          if (!out.destroyed && !out.writableEnded) out.end();
          await new Promise<void>((done) =>
            finished(out, (e) => {
              unwritten ??= e ?? undefined;
              done();
            }),
          );
        } catch (e) {
          unwritten ??= e instanceof Error ? e : new Error(String(e));
        }
        if (first instanceof Error) reject(first);
        else if (unwritten !== undefined)
          reject(new Error(`write the transcript: ${unwritten.message}`));
        else resolve(first);
      })();
    };

    // While the transcript is behind, the CLI's output waits: one listener, however many writes.
    /**
     * Writes `text` to the transcript, counted in the bytes it is written as: a byte the CLI
     * printed that is not UTF-8 is written as three. Past `OUTPUT_MAX`, the run fails, and it is
     * not written. False then.
     */
    let written = 0;
    const write = (text: string): boolean => {
      const n = Buffer.byteLength(text, "utf8");
      if (written + n > OUTPUT_MAX) {
        past();
        return false;
      }
      written += n;
      let full: boolean;
      try {
        at("transcript write");
        full = !out.write(text);
      } catch (e) {
        throw failed("transcript write", e);
      }
      if (full && !paused) {
        paused = true;
        child.stdout.pause();
        out.once(
          "drain",
          guard("transcript drain", () => {
            paused = false;
            if (!settled) child.stdout.resume();
          }),
        );
      }
      return true;
    };
    // Its failure is kept whenever it comes, the run settled or not: it is said when the run ends.
    out.on("error", (e: Error) => {
      unwritten ??= e;
    });
    out.on(
      "error",
      guard("transcript error", (e: Error) => {
        finish(new Error(`write the transcript: ${e.message}`));
      }),
    );

    const line = (text: string) => {
      if (!write(`${text}\n`)) return;
      let event: unknown;
      try {
        event = JSON.parse(text);
      } catch {
        return;
      }
      let stop: unknown;
      try {
        at("event handler");
        stop = onEvent(event);
      } catch (e) {
        finish(failed("event handler", e));
        return;
      }
      if (stop === undefined) return;
      if (typeof stop === "string") {
        finish({ _tag: "OverTurns", why: stop });
        return;
      }
      // A handler that gave anything else, a promise among them, is not one: its rejection is
      // caught, and the run fails saying so.
      if (typeof (stop as PromiseLike<unknown>).then === "function")
        Promise.resolve(stop).catch(() => {});
      finish(failed("event handler", new Error("it gave neither a reason nor nothing")));
    };

    child.on(
      "error",
      guard("spawn error", (e: NodeJS.ErrnoException) =>
        finish(new Error(`spawn ${name}: ${osError(e)}`)),
      ),
    );
    const past = () =>
      finish({
        _tag: "Failed",
        why: `${name} printed more than ${OUTPUT_MAX / (1024 * 1024)} MiB`,
      });
    /** Counts what a pipe gave: past `OUTPUT_MAX`, the run fails, and the chunk is not taken. */
    let printed = 0;
    const over = (chunk: Buffer) => {
      printed += chunk.length;
      if (printed <= OUTPUT_MAX) return false;
      past();
      return true;
    };
    child.stderr.on(
      "data",
      guard("stderr", (chunk: Buffer) => {
        if (!over(chunk)) err.add(chunk);
      }),
    );
    const outText = new StringDecoder("utf8");
    child.stdout.on(
      "data",
      guard("stdout", (chunk: Buffer) => {
        if (!over(chunk)) take(outText.write(chunk));
      }),
    );
    /** Text of stdout, cut into lines. */
    const take = (text: string) => {
      let rest = text;
      while (!settled) {
        const nl = rest.indexOf("\n");
        const part = nl < 0 ? rest : rest.slice(0, nl);
        if (!overlong) {
          pending += part;
          if (pending.length > LINE_MAX) {
            // Kept cut in the transcript, and not read as an event.
            write(`${pending.slice(0, LINE_MAX)}\n`);
            pending = "";
            overlong = true;
          }
        }
        if (nl < 0) return;
        if (!overlong) line(pending);
        pending = "";
        overlong = false;
        rest = rest.slice(nl + 1);
      }
    };
    // Its output is read: what is left of stderr is read for the drain too, then it ends.
    const ended = () => {
      if (ending || settled) return;
      ending = true;
      take(outText.end());
      if (settled) return;
      if (pending !== "" && !overlong) line(pending);
      pending = "";
      if (settled) return;
      const exit = guard("drain wait", () => {
        if (status !== undefined) finish({ _tag: "Exited", status, stderr: err.text() });
      });
      if (child.stderr.readableEnded) return exit();
      // Its stderr's end, or the drain's: whichever is first, the other is let go of.
      const drained = setTimeout(() => {
        child.stderr.off("end", done);
        exit();
      }, DRAIN_MS);
      timers.push(drained);
      const done = () => {
        clearTimeout(drained);
        exit();
      };
      child.stderr.once("end", done);
    };
    child.stdout.on(
      "end",
      guard("stdout end", () => {
        // Output closed before the CLI exited: its exit tells the rest.
        if (status !== undefined) ended();
      }),
    );
    void started.exited.then(
      guard("exit", ({ code, signal }: Group.Exit) => {
        exited = true;
        status = statusOf(code, signal);
        if (child.stdout.readableEnded) return ended();
        // What it left running may hold its output open: read on for the drain, then stop.
        timers.push(setTimeout(guard("drain wait", ended), DRAIN_MS));
      }),
    );
    timers.push(
      setTimeout(
        guard("timeout", () =>
          finish({ _tag: "TimedOut", why: `${name} did not finish in ${duration(timeoutMs)}` }),
        ),
        timeoutMs,
      ),
    );
  });
