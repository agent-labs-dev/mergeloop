// A killed writer in the command's own group must not be reported as an escaped holder.
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "@effect/vitest";

it.skipIf(process.platform !== "linux")(
  "does not intermittently report a killed output-budget writer as left running",
  () => {
    const command = new URL("../src/command.ts", import.meta.url).href;
    const script = `
    import * as Command from ${JSON.stringify(command)};
    const results = [];
    for (let i = 0; i < 200; i++) {
      const ran = await Command.run(process.argv[1], "yes; touch never", 30_000, 1024 * 1024);
      if (ran.left !== "none") results.push(ran.left);
    }
    console.log(JSON.stringify(results));
  `;
    // Reap orphans even when the test container's PID 1 does not. Without this, unrelated
    // zombie groups would obscure the buffered-output classification being tested.
    const reaper = `
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
if libc.prctl(36, 1, 0, 0, 0) != 0:
    raise OSError(ctypes.get_errno(), "PR_SET_CHILD_SUBREAPER")
pid = os.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
status = None
while True:
    try:
        got, code = os.waitpid(-1, 0)
        if got == pid:
            status = code
    except ChildProcessError:
        break
sys.exit(os.waitstatus_to_exitcode(status))
`;
    const output = execFileSync(
      "python3",
      [
        "-c",
        reaper,
        process.execPath,
        "--input-type=module",
        "-e",
        script,
        mkdtempSync(join(tmpdir(), "command-output-cleanup-")),
      ],
      { encoding: "utf8", timeout: 25_000 },
    );
    expect(JSON.parse(output)).toEqual([]);
  },
  30_000,
);
