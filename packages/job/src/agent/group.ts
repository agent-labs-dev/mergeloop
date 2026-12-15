// A process group: what an agent run started, which it may leave running.
// `crates/resolver/src/group.rs`.
//
// A group is signalled only while the job program can prove it is still the one it started: once
// every process of a group has ended its id may be another's. The proof is the group's leader, the
// holder, a child of the job program's own: it starts the command in the group, waits for it, says
// how it ended on a pipe, and then waits to be killed. Until the job program has reaped it, its pid,
// which is the group's id, is no one else's. Node reaps it as it ends, so it is left as no zombie,
// whatever the machine's PID 1 does. Every signal to a group goes through one guard, which spends
// that proof: a group is killed once, and never signalled after.
//
// A group is alive while a process of it can still run: on Linux, read from `/proc`, where a zombie
// is not one; elsewhere, while it can be signalled. On Linux one SIGKILL to a group reaches every
// process of it: a fork that races it is restarted by the kernel, so none is born outside it.
// Elsewhere, macOS among them, a process forked in the instant the kill lands can outlive it.
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { accessSync, constants, readdirSync, readFileSync, statSync } from "node:fs";
import { constants as os } from "node:os";
import { delimiter, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import * as Option from "effect/Option";

/** The longest a stopped group is waited for. */
export const STOP_WAIT_MS = 10_000;

/** That a group is still the one it was: its holder is unreaped, and no signal has spent it. */
export interface Proof {
  open: boolean;
  /** Its holder has ended and been reaped. */
  readonly closed: Promise<void>;
}

/** A process group, named by the pid of the process that leads it, and its proof, if it has one. */
export interface Group {
  readonly pid: number;
  readonly proof?: Proof;
}

/** How the command run in a group ended: as Node says it of a child. */
export interface Exit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/**
 * The holder: runs the command in its group as its own child, without the pipe, lets go at once of
 * the job program's other pipes, which the command holds, waits for it, writes how it ended on the
 * pipe, and waits on the pipe until it is killed. Perl, as a shell's `$?` after `wait` cannot tell
 * an exit of 129 from SIGHUP: Perl's `$?` is the wait status itself. `/usr/bin/perl` is Debian's
 * `perl-base`, which Debian marks essential, as `/bin/sh` is, and macOS ships it. Stdin is the
 * holder's own, untouched until the command has it. Written: `x <status>` for an exit, `s <signal>`
 * for a death by a signal. A command it cannot run exits 127, as a shell's does: one whose
 * arguments and environment are past what `execve` takes among them.
 *
 * The holder runs with an empty environment, so nothing of the command's (its locale, `PERL5LIB`,
 * `PERL5OPT`, `PERLIO`) reaches Perl: it writes nothing, reads no file of the caller's, and keeps
 * its descriptors as they are. The command's environment comes on the pipe, read before anything
 * else, and is the command's alone: its length in bytes in decimal and a newline, then each
 * `NAME=VALUE` and a NUL. The holder's arguments hold no more than the command's own. A pipe
 * closed before all of it is read, its length line unended among them, runs nothing: the holder
 * exits 125. Two entries that name one
 * variable once split at their first `=`, as `A` and `A=B`, reach the command as one, the later.
 */
export const HOLDER = [
  // Opened close-on-exec, as Perl opens every descriptor past `$^F`, 2: the command has none of it.
  'open(my $s, "+<&=", 3) or exit 125;',
  'my ($n, $c, $e) = ("", "", "");',
  'while (sysread($s, $c, 1) == 1 && $c ne "\n") { $n .= $c }',
  // The length counts only once its newline is read: a pipe closed after the digits ran nothing.
  'exit 125 unless $c eq "\n" && $n =~ /^\\d+$/;',
  "while (length($e) < $n) { sysread($s, $e, $n - length($e), length($e)) or exit 125 }",
  // Each entry is split at its first `=`, as the C library reads `NAME=VALUE`.
  "%ENV = map { split /=/, $_, 2 } split /\\0/, $e;",
  "my $p = fork; exit 125 unless defined $p;",
  "if ($p == 0) { exec { $ARGV[0] } @ARGV; exit 127 }",
  'open(STDIN, "<", "/dev/null"); open(STDOUT, ">", "/dev/null"); open(STDERR, ">", "/dev/null");',
  // Asked again only when a signal cut the wait short: EINTR, 4 on Linux and macOS.
  "1 while waitpid($p, 0) == -1 && $! == 4;",
  'syswrite($s, ($? & 127) ? "s " . ($? & 127) . "\n" : "x " . ($? >> 8) . "\n");',
  "sysread($s, my $b, 1);",
].join(" ");

/** Where `spawn` finds an executable when its environment has no `PATH`: libuv's, as the C library's. */
export const DEFAULT_PATH = "/usr/bin:/bin";

/**
 * Where `file` is found, as Node's spawn finds it: a name with a slash as a path from `cwd`; any
 * other on `PATH`, or `DEFAULT_PATH` when it has none, each entry from `cwd`, an empty one being
 * `cwd` itself; the first regular file it may run. Else why not, as the spawn would say: EACCES
 * when one was there that may not be run, else ENOENT.
 */
export const which = (
  file: string,
  path: string | undefined,
  cwd: string,
): { readonly found: string } | { readonly refused: "ENOENT" | "EACCES" } => {
  /** Runs it, may not, or is not there. */
  const look = (f: string): "run" | "EACCES" | "ENOENT" => {
    try {
      statSync(f);
    } catch {
      return "ENOENT";
    }
    try {
      accessSync(f, constants.X_OK);
      return statSync(f).isFile() ? "run" : "EACCES";
    } catch {
      return "EACCES";
    }
  };
  if (file.includes("/")) {
    const f = resolve(cwd, file);
    const seen = look(f);
    return seen === "run" ? { found: f } : { refused: seen };
  }
  let denied = false;
  for (const dir of (path ?? DEFAULT_PATH).split(delimiter)) {
    const f = join(dir === "" ? cwd : resolve(cwd, dir), file);
    const seen = look(f);
    if (seen === "run") return { found: f };
    denied ||= seen === "EACCES";
  }
  return { refused: denied ? "EACCES" : "ENOENT" };
};

/** A command not found, or not to be run: refused as a spawn refuses it, with nothing started. */
const refusal = (file: string, code: "ENOENT" | "EACCES") =>
  Object.assign(new Error(`spawn ${file} ${code}`), {
    code,
    errno: -os.errno[code],
    syscall: `spawn ${file}`,
    path: file,
  }) as NodeJS.ErrnoException;

/**
 * A signal's name, as Node's spawn names it: the first the platform lists for its number; one it
 * has no name for, as Linux's realtime signals, `SIG<n>`.
 */
export const signalName = (n: number): NodeJS.Signals =>
  (Object.entries(os.signals).find(([, v]) => v === n)?.[0] ?? `SIG${n}`) as NodeJS.Signals;

/**
 * The command's environment as the holder reads it: its length in bytes, a newline, then each
 * `NAME=VALUE` and a NUL, each in UTF-8, as Node's spawn writes an environment. A name or value
 * with a NUL is refused as Node's spawn refuses it: no entry may be cut short.
 */
export const environmentOf = (env: Readonly<Record<string, string>>): Buffer => {
  const entries: Array<Buffer> = [];
  for (const [name, value] of Object.entries(env)) {
    for (const [what, text] of [
      [`options.env['${name}']`, value],
      ["options.env", name],
    ] as const)
      if (text.includes("\0"))
        throw Object.assign(
          new TypeError(`The property '${what}' must be a string without null bytes.`),
          { code: "ERR_INVALID_ARG_VALUE" },
        );
    entries.push(Buffer.from(`${name}=${value}\0`, "utf8"));
  }
  const body = Buffer.concat(entries);
  return Buffer.concat([Buffer.from(`${body.length}\n`), body]);
};

/** What the holder wrote: `x <status>`, an exit, or `s <signal>`, a death by that signal. */
export const exitOf = (said: string): Exit | undefined => {
  const line = /^([xs]) (\d+)\n/.exec(said);
  if (line === null) return undefined;
  const n = Number(line[2]);
  return line[1] === "x" ? { code: n, signal: null } : { code: null, signal: signalName(n) };
};

/**
 * Starts `file`, found as `which` finds it, in a group of its own under its holder. One that is not
 * found is refused, thrown as a spawn's ENOENT: nothing is started. `exited` is how the command
 * ended: what the holder said, or, killed with its group before it could, how the holder ended.
 */
export const spawn = (
  file: string,
  args: ReadonlyArray<string>,
  o: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly stdin: "ignore" | "pipe";
  },
): {
  readonly child: ChildProcess;
  readonly group: Option.Option<Group>;
  readonly exited: Promise<Exit>;
} => {
  const lookup = which(file, o.env.PATH, o.cwd);
  if ("refused" in lookup) throw refusal(file, lookup.refused);
  const environment = environmentOf(o.env);
  const child = nodeSpawn("/usr/bin/perl", ["-e", HOLDER, "--", lookup.found, ...args], {
    cwd: o.cwd,
    env: {},
    detached: true,
    stdio: [o.stdin, "pipe", "pipe", "pipe"],
  });
  (child.stdio[3] as Writable | null)?.write(environment);
  let reaped: () => void = () => {};
  const proof: Proof = { open: true, closed: new Promise<void>((done) => (reaped = done)) };
  let said: Exit | undefined;
  const exited = new Promise<Exit>((done) => {
    const status = child.stdio[3] as Readable | null;
    let text = "";
    status?.setEncoding("utf8");
    status?.on("error", () => {});
    status?.on("data", (chunk: string) => {
      text += chunk;
      if (said !== undefined) return;
      said = exitOf(text);
      if (said !== undefined) done(said);
    });
    child.once("exit", (code, signal) => {
      proof.open = false;
      reaped();
      if (said === undefined) done({ code, signal });
    });
    child.once("error", () => {
      proof.open = false;
      reaped();
    });
  });
  return { child, group: Option.map(ledBy(child.pid ?? 0), (g) => ({ ...g, proof })), exited };
};

/**
 * The group led by `pid`: none for pid 0, which is no process, for 1, whose group is the
 * system's, or for a pid past what a pid can be.
 */
export const ledBy = (pid: number): Option.Option<Group> =>
  Number.isInteger(pid) && pid > 1 && pid <= 2 ** 31 - 1 ? Option.some({ pid }) : Option.none();

/** The pid of its leader. */
export const leader = (g: Group): number => g.pid;

/** Whether a process of the group can still be signalled: one it may not signal still is. */
export const exists = (
  g: Group,
  kill: (pid: number, signal: 0) => unknown = process.kill,
): boolean => {
  try {
    kill(-g.pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The processes of group `pgid` that can still run, as `/proc` says: a zombie is not one. */
export const runningIn = (pgid: number, proc = "/proc"): Array<number> => {
  const found: Array<number> = [];
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = readFileSync(join(proc, name, "stat"), "utf8");
    } catch {
      continue;
    }
    // `pid (comm) state ppid pgrp …`: the name may hold anything, so read past its last paren.
    const [state, , pgrp] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(pgrp) === pgid && state !== "Z" && state !== "X") found.push(Number(name));
  }
  return found;
};

/** Whether a process of the group can still run: the one answer every wait and report reads. */
export const alive = (g: Group): boolean =>
  process.platform === "linux" ? runningIn(g.pid).length > 0 : exists(g);

/**
 * The one way a group is signalled: only while its proof holds, which the signal spends. False
 * when it was not sent.
 */
const signal = (g: Group, s: NodeJS.Signals): boolean => {
  if (g.proof?.open !== true) return false;
  g.proof.open = false;
  try {
    process.kill(-g.pid, s);
  } catch {
    // None is left that it may signal.
  }
  return true;
};

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/**
 * Kills every process of the group, once, while its proof holds, and waits until its holder is
 * reaped and no process of it can run, for at most `STOP_WAIT_MS`: looking, which signals nothing.
 * A group with no proof is not waited for; one whose proof is spent is waited for, unsignalled.
 */
export const stop = async (g: Group): Promise<void> => {
  const proof = g.proof;
  if (proof === undefined) return;
  const deadline = performance.now() + STOP_WAIT_MS;
  signal(g, "SIGKILL");
  let late: NodeJS.Timeout | undefined;
  await Promise.race([
    proof.closed,
    new Promise<void>((done) => {
      late = setTimeout(done, STOP_WAIT_MS);
    }),
  ]);
  clearTimeout(late);
  while (alive(g) && performance.now() < deadline) await sleep(20);
};

/** Every group the job program started that may still have a process: what `stopAll` kills. */
const tracked = new Set<Group>();

/** Counts `g` among the groups `stopAll` kills, until it is `untrack`ed. */
export const track = (g: Group): void => {
  tracked.add(g);
};

/** No longer counts `g`: once it cannot be signalled, or none of it can run. */
export const untrack = (g: Group): void => {
  if (g.proof?.open !== true || !alive(g)) tracked.delete(g);
};

/** The groups `stopAll` would kill now. */
export const running = (): ReadonlySet<Group> => tracked;

/**
 * Kills every group still counted, at once and without waiting: the job program's last act on
 * SIGTERM, so nothing it started, an agent's CLI, a git or a verify command, outlives it. Through
 * the one guard: a group already signalled is not signalled again.
 */
export const stopAll = (): void => {
  for (const g of tracked) signal(g, "SIGKILL");
};
