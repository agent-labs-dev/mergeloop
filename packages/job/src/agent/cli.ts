// Runs an agent CLI that prints one JSON event a line, and keeps every line as its transcript:
// `crates/resolver/src/cli.rs`. Node has hazards the Rust has not, each handled here:
// - output is streamed, never buffered whole: a line past `LINE_MAX` is cut, stderr keeps only
//   its last `STDERR_MAX`, and the CLI's output waits while the transcript is behind;
// - the CLI runs in a process group of its own, which is stopped however the run ends, so
//   nothing it started outlives it or holds its output open past `DRAIN_MS`.
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { closeSync, createWriteStream, mkdirSync, openSync } from "node:fs";
import { constants } from "node:os";
import { dirname } from "node:path";
import { finished, type Readable, type Writable } from "node:stream";
import * as Option from "effect/Option";
import * as Group from "./group.ts";

/** How a CLI is started. */
export interface Spawn {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
}

/** How a CLI run ended, once it started. */
export type Ended =
  /** It exited by itself: its status as Rust's `ExitStatus` prints it, and its stderr's end. */
  | { readonly _tag: "Exited"; readonly status: string; readonly stderr: string }
  /** The run stopped it, as it does once it went over its turns. Why. */
  | { readonly _tag: "OverTurns"; readonly why: string }
  /** It ran out of time. Says so. */
  | { readonly _tag: "TimedOut"; readonly why: string };

/** How long the output of a CLI that exited is still read: what it left running may hold it. */
export const DRAIN_MS = 2_000;
/** The longest line read as an event; the rest of a longer one is dropped. */
export const LINE_MAX = 16 * 1024 * 1024;
/** The most of stderr kept: its end. */
export const STDERR_MAX = 64 * 1024;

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

const statusOf = (code: number | null, signal: NodeJS.Signals | null): string =>
  signal !== null ? `signal: ${constants.signals[signal]} (${signal})` : `exit status: ${code}`;

/** Every group a run still has, which `stopAll` kills. */
const running = new Set<Group.Group>();

/**
 * Kills every group a run still has, at once and without waiting: the job program's last act on
 * SIGTERM, so nothing a CLI started outlives it.
 */
export const stopAll = (): void => {
  for (const g of running) {
    try {
      process.kill(-g.pid, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
};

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

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/**
 * Runs `spawned`, handing each JSON event to `onEvent`, which stops the run by naming why, and
 * writing every line to `transcript` (a path, or a stream). An error when the CLI could not start
 * or its transcript could not be written; otherwise how it ended. Either way, only once its whole
 * group is stopped.
 */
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
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(spawned.command, [...spawned.args], {
        cwd: spawned.cwd,
        env: { ...spawned.env },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      // Nothing started: the transcript opened for it is closed before the run fails.
      if (fd !== undefined) closeSync(fd);
      reject(new Error(`spawn ${name}: ${(e as Error).message}`));
      return;
    }
    const out: Writable =
      typeof transcript === "string"
        ? createWriteStream(transcript, { fd: fd as number })
        : transcript;
    const group = Group.ledBy(child.pid ?? 0);
    if (Option.isSome(group)) running.add(group.value);
    let stderr = "";
    let pending = "";
    let overlong = false;
    let settled = false;
    let ending = false;
    let paused = false;
    let status: string | undefined;
    const timers: Array<NodeJS.Timeout> = [];

    /** The transcript's first failure, whenever it comes: the run is not over until it is written. */
    let unwritten: Error | undefined;
    const finish = (ended: Ended | Error) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      child.stdout.destroy();
      child.stderr.destroy();
      void (async () => {
        if (Option.isSome(group)) {
          await Group.stop(group.value);
          running.delete(group.value);
        }
        // Written, flushed and closed before the run says how it ended. A failure on the way
        // reaches `out.on("error")` first.
        if (!out.destroyed && !out.writableEnded) out.end();
        await new Promise<void>((done) =>
          finished(out, (e) => {
            unwritten ??= e ?? undefined;
            done();
          }),
        );
        if (ended instanceof Error) reject(ended);
        else if (unwritten !== undefined)
          reject(new Error(`write the transcript: ${unwritten.message}`));
        else resolve(ended);
      })();
    };

    // While the transcript is behind, the CLI's output waits: one listener, however many writes.
    const write = (text: string) => {
      if (!out.write(text) && !paused) {
        paused = true;
        child.stdout.pause();
        out.once("drain", () => {
          paused = false;
          if (!settled) child.stdout.resume();
        });
      }
    };
    out.on("error", (e) => {
      unwritten ??= e;
      finish(new Error(`write the transcript: ${e.message}`));
    });

    const line = (text: string) => {
      write(`${text}\n`);
      let event: unknown;
      try {
        event = JSON.parse(text);
      } catch {
        return;
      }
      const stop = onEvent(event);
      if (stop !== undefined) finish({ _tag: "OverTurns", why: stop });
    };

    child.on("error", (e) => finish(new Error(`spawn ${name}: ${osError(e)}`)));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_MAX);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      let rest = chunk;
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
    });
    // Its output is read: what is left of stderr is read for the drain too, then it ends.
    const ended = () => {
      if (ending || settled) return;
      ending = true;
      if (pending !== "" && !overlong) line(pending);
      pending = "";
      const stderrDone = child.stderr.readableEnded
        ? Promise.resolve()
        : Promise.race([
            new Promise<void>((done) => child.stderr.once("end", done)),
            sleep(DRAIN_MS),
          ]);
      void stderrDone.then(() => {
        if (status !== undefined) finish({ _tag: "Exited", status, stderr });
      });
    };
    child.stdout.on("end", () => {
      if (status === undefined) {
        // Output closed before the CLI exited: its exit tells the rest.
        child.once("exit", () => ended());
        return;
      }
      ended();
    });
    child.on("exit", (code, signal) => {
      status = statusOf(code, signal);
      if (child.stdout.readableEnded) return ended();
      // What it left running may hold its output open: read on for the drain, then stop.
      timers.push(setTimeout(ended, DRAIN_MS));
    });
    timers.push(
      setTimeout(
        () => finish({ _tag: "TimedOut", why: `${name} did not finish in ${duration(timeoutMs)}` }),
        timeoutMs,
      ),
    );
  });
