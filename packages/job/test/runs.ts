// Whether a process can still run, as the job program's own looks read it.
import { readFileSync } from "node:fs";

/**
 * Whether process `pid` can still run: on Linux, as `/proc` says, where one killed but not yet
 * reaped by whatever adopted it is not; elsewhere, while it can be signalled.
 */
export const runs = (pid: number): boolean => {
  if (process.platform === "linux") {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      return false;
    }
    const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    return state !== "Z" && state !== "X";
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
