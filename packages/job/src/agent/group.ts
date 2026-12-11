// A process group: what an agent run started, which it may leave running.
// `crates/resolver/src/group.rs`.
//
// A group is signalled only while the job program can prove it is still the one it started: once
// every process of a group has ended its id may be another's. The proof is a member of the group
// of the job program's own, the sentinel: forked into it before the command is run, holding a pipe
// to the job program and nothing else, and ending only when the group is killed. While that pipe is
// open, a process of the group is alive, so its id is this group's. Node gives no other: it reaps
// the leader before it says it exited, and the container's PID 1 is `timeout`, which reaps no
// other process. On Linux one SIGKILL to a group reaches every process of it: a fork that races it
// is restarted by the kernel, so none is born outside it.
import { type ChildProcess, spawn as nodeSpawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import * as Option from "effect/Option";

/** The longest a stopped group is waited for. */
export const STOP_WAIT_MS = 10_000;

/** That a group is still the one it was: its sentinel holds its pipe open. */
export interface Proof {
  open: boolean;
  readonly closed: Promise<void>;
}

/** A process group, named by the pid of the process that leads it, and its proof, if it has one. */
export interface Group {
  readonly pid: number;
  readonly proof?: Proof;
}

/**
 * Forks the sentinel into the group, then runs the command as its leader, without the pipe: closed
 * by an `exec` of its own, as `exec cmd 3>&-` keeps a copy of it open in the command in some shells.
 */
const SENTINEL = '(exec </dev/null >/dev/null 2>&1; read _ <&3) & exec 3>&-; exec "$@"';

/** Where `file` is found as a spawn would find it, if it is: on `PATH`, unless it names a path. */
const which = (file: string, path: string | undefined, cwd: string): string | undefined => {
  const runnable = (f: string) => {
    try {
      accessSync(f, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (file.includes("/")) {
    const f = isAbsolute(file) ? file : resolve(cwd, file);
    return runnable(f) ? f : undefined;
  }
  for (const dir of (path ?? "").split(delimiter)) {
    if (dir === "") continue;
    const f = join(isAbsolute(dir) ? dir : resolve(cwd, dir), file);
    if (runnable(f)) return f;
  }
  return undefined;
};

/**
 * Starts `file` as the leader of a group of its own, with the group's sentinel. A file that is not
 * found is spawned as it is, to fail as a spawn does: no group, nothing to signal.
 */
export const spawn = (
  file: string,
  args: ReadonlyArray<string>,
  o: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly stdin: "ignore" | "pipe";
  },
): { readonly child: ChildProcess; readonly group: Option.Option<Group> } => {
  const found = which(file, o.env.PATH, o.cwd);
  if (found === undefined) {
    const child = nodeSpawn(file, [...args], {
      cwd: o.cwd,
      env: { ...o.env },
      detached: true,
      stdio: [o.stdin, "pipe", "pipe"],
    });
    return { child, group: Option.none() };
  }
  const child = nodeSpawn("/bin/sh", ["-c", SENTINEL, "mergeloop-group", found, ...args], {
    cwd: o.cwd,
    env: { ...o.env },
    detached: true,
    stdio: [o.stdin, "pipe", "pipe", "pipe"],
  });
  let closed: () => void = () => {};
  const proof: Proof = { open: true, closed: new Promise<void>((done) => (closed = done)) };
  const sentinel = child.stdio[3] as Readable | null;
  if (sentinel === null) {
    proof.open = false;
    closed();
  } else {
    sentinel.on("error", () => {});
    sentinel.on("close", () => {
      proof.open = false;
      closed();
    });
    sentinel.resume();
  }
  return { child, group: Option.map(ledBy(child.pid ?? 0), (g) => ({ ...g, proof })) };
};

/**
 * The group led by `pid`: none for pid 0, which is no process, for 1, whose group is the
 * system's, or for a pid past what a pid can be.
 */
export const ledBy = (pid: number): Option.Option<Group> =>
  Number.isInteger(pid) && pid > 1 && pid <= 2 ** 31 - 1 ? Option.some({ pid }) : Option.none();

/** The pid of its leader. */
export const leader = (g: Group): number => g.pid;

/** Whether a process of the group is left: one it may not signal still is. */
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

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/**
 * Kills every process of the group, once, while its proof holds, and waits until no process of it
 * is left, for at most `STOP_WAIT_MS`: looking, which signals nothing. A group with no proof, one
 * whose proof has ended, or one already stopped, is not signalled at all.
 */
export const stop = async (g: Group): Promise<void> => {
  const proof = g.proof;
  if (proof === undefined) return;
  const deadline = performance.now() + STOP_WAIT_MS;
  const signal = (s: NodeJS.Signals) => {
    try {
      process.kill(-g.pid, s);
    } catch {
      // None is left that it may signal.
    }
  };
  // Once: on Linux, where the job program runs, the kernel restarts a fork that races a kill to a
  // group, so none of it is born outside the kill. Elsewhere, macOS among them, a process forked
  // in the instant the kill lands can outlive it: a limit of the platform, not signalled after.
  // Stopped once: whatever comes after, nothing signals this id again. A group whose proof has
  // ended, by this kill or another, is waited for all the same: that signals nothing.
  if (proof.open) {
    proof.open = false;
    signal("SIGKILL");
  }
  // Its sentinel's pipe closed, so nothing of the run is left open; then none of it is left.
  let late: NodeJS.Timeout | undefined;
  await Promise.race([
    proof.closed,
    new Promise<void>((done) => {
      late = setTimeout(done, STOP_WAIT_MS);
    }),
  ]);
  clearTimeout(late);
  while (exists(g) && performance.now() < deadline) await sleep(20);
};

/** Every group the job program started that may still have a process: what `stopAll` kills. */
const tracked = new Set<Group>();

/** Counts `g` among the groups `stopAll` kills, until it is `untrack`ed. */
export const track = (g: Group): void => {
  tracked.add(g);
};

/** No longer counts `g`: once it cannot be signalled, its proof ended, or none of it is left. */
export const untrack = (g: Group): void => {
  if (g.proof?.open !== true || !exists(g)) tracked.delete(g);
};

/** The groups `stopAll` would kill now. */
export const running = (): ReadonlySet<Group> => tracked;

/**
 * Kills every group still counted, at once and without waiting: the job program's last act on
 * SIGTERM, so nothing it started, an agent's CLI, a git or a verify command, outlives it.
 */
export const stopAll = (): void => {
  for (const g of tracked) {
    // Only a group its proof still holds for.
    if (g.proof?.open !== true) continue;
    try {
      process.kill(-g.pid, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
};
