// A non-reaping container init must not make every successful command wait STOP_WAIT_MS.
import { execFileSync } from "node:child_process";
import { expect, it } from "@effect/vitest";

it.skipIf(process.platform !== "linux")(
  "does not report its dead sentinel as a group left running",
  () => {
    const child = new URL("../../src/child.ts", import.meta.url).href;
    const budget = new URL("../../src/budget.ts", import.meta.url).href;
    const script = `
    import * as Child from ${JSON.stringify(child)};
    import * as Budget from ${JSON.stringify(budget)};
    const started = performance.now();
    const result = await Child.run({
      file: "/bin/true", args: [], cwd: "/tmp", env: {},
      budget: Budget.of("true", { bytes: 1024, entries: 0, ms: 30000 }),
      stdout: () => {}, stderr: () => {},
    });
    console.log(JSON.stringify({ result, elapsed: performance.now() - started }));
  `;
    // Become the orphan's parent independently of the machine's PID 1. Do not reap the
    // sentinel until Node has answered, just as a container init without a reaper behaves.
    const output = execFileSync(
      "python3",
      [
        "-c",
        `
import ctypes, os, subprocess, sys
assert ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) == 0
try:
    result = subprocess.run([sys.argv[1], "--input-type=module", "-e", sys.argv[2]], capture_output=True, text=True, timeout=25)
    sys.stdout.write(result.stdout)
    sys.stderr.write(result.stderr)
    assert result.returncode == 0
finally:
    while True:
        try:
            if os.waitpid(-1, os.WNOHANG)[0] == 0:
                break
        except ChildProcessError:
            break
`,
        process.execPath,
        script,
      ],
      { encoding: "utf8", timeout: 30000 },
    );
    const { result, elapsed } = JSON.parse(output);
    expect(elapsed, "a dead sentinel must not cost STOP_WAIT_MS").toBeLessThan(2000);
    expect(result).toMatchObject({ _tag: "Exited", code: 0, left: "none" });
  },
  35000,
);
