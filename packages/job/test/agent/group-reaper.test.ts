// A group under a parent that reaps nothing, as some container inits: what a command started and
// left to it ends as a zombie of the group, which is not a process that can still run.
import { execFileSync } from "node:child_process";
import { expect, it } from "@effect/vitest";

/** Runs `body`, an ES module, as a child of a subreaper that reaps nothing until it has ended. */
const underReaperThatReapsNothing = (body: string): string =>
  execFileSync(
    "python3",
    [
      "-c",
      `
import ctypes, subprocess, sys
assert ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) == 0
r = subprocess.run([sys.argv[1], "--input-type=module", "-e", sys.argv[2]], capture_output=True, text=True, timeout=40)
sys.stdout.write(r.stdout); sys.stderr.write(r.stderr)
assert r.returncode == 0
`,
      process.execPath,
      body,
    ],
    { encoding: "utf8", timeout: 45_000 },
  );

it.skipIf(process.platform !== "linux")(
  "answers at once, and leaves nothing, for a group whose orphan ended a zombie",
  () => {
    const child = JSON.stringify(new URL("../../src/child.ts", import.meta.url).href);
    const budget = JSON.stringify(new URL("../../src/budget.ts", import.meta.url).href);
    const { result, elapsed } = JSON.parse(
      underReaperThatReapsNothing(`
        import * as Child from ${child};
        import * as Budget from ${budget};
        const started = performance.now();
        const result = await Child.run({
          file: "/bin/sh", args: ["-c", "sleep 30 >/dev/null 2>&1 & exit 0"], cwd: "/tmp", env: {},
          budget: Budget.of("sh", { bytes: 1024, entries: 0, ms: 30_000 }),
          stdout: () => {}, stderr: () => {},
        });
        console.log(JSON.stringify({ result, elapsed: performance.now() - started }));
      `),
    );
    expect(result).toMatchObject({ _tag: "Exited", code: 0, left: "none" });
    expect(elapsed).toBeLessThan(2_000);
  },
  50_000,
);
