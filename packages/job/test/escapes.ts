// A process that escapes the group of the command that starts it, as a command run by a
// repository's code may: for tests of the bounds that must hold whatever it does.
import { readFileSync } from "node:fs";

/**
 * A command that starts a process in a session of its own, outside the group, holding the output
 * open for ten seconds; it goes on once that process is running. Its pid is written to `pidFile`.
 */
export const escapes = (pidFile: string) =>
  `perl -MPOSIX -e 'POSIX::setsid(); open(my $f, ">", "${pidFile}.tmp"); print $f $$; close $f; rename("${pidFile}.tmp", "${pidFile}"); sleep 10' & while [ ! -e ${pidFile} ]; do sleep 0.01; done`;

export const escaped = (pidFile: string) => {
  const pid = Number(readFileSync(pidFile, "utf8"));
  return {
    pid,
    [Symbol.dispose]: () => {
      try {
        // Its session: it, and what it forked.
        process.kill(-pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    },
  };
};
