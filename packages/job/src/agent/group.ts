// A process group: what an agent run started, which it may leave running.
// `crates/resolver/src/group.rs`.
import * as Option from "effect/Option";

/** The longest a stopped group is waited for. */
export const STOP_WAIT_MS = 10_000;

/** A process group, named by the pid of the process that leads it. */
export interface Group {
  readonly pid: number;
}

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

/**
 * Kills every process of the group and waits until none is left, for at most `STOP_WAIT_MS`: again
 * each time it looks, as a process the group forked while the kill landed may have escaped it.
 */
export const stop = async (g: Group): Promise<void> => {
  const deadline = performance.now() + STOP_WAIT_MS;
  for (;;) {
    try {
      process.kill(-g.pid, "SIGKILL");
    } catch {
      // None is left that it may kill, which `exists` then tells.
    }
    if (!exists(g) || performance.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
