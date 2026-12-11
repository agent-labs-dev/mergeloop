// Executables found through Node's default PATH or an empty PATH entry still need a group.
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Budget from "../src/budget.ts";
import * as Child from "../src/child.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("executable lookup keeps timeout cleanup", () => {
  const environments: ReadonlyArray<Readonly<Record<string, string>>> = [{}, { PATH: "" }];
  for (const env of environments)
    it(`stops a command with ${"PATH" in env ? "an empty PATH entry" : "the default PATH"}`, async () => {
      const cwd = mkdtempSync(join(tmpdir(), "child-path-"));
      symlinkSync("/bin/sh", join(cwd, "sh"));
      let pid: number | undefined;
      try {
        const ended = await Child.run({
          file: "sh",
          args: ["-c", "echo $$ > pid; exec /bin/sleep 30"],
          cwd,
          env,
          budget: Budget.of("sh", { bytes: 1024, entries: 0, ms: 1000 }),
          stdout: () => {},
          stderr: () => {},
        });
        pid = Number(readFileSync(join(cwd, "pid"), "utf8"));
        expect(ended).toMatchObject({ _tag: "Cut", why: "timeout" });
        expect(alive(pid), "the command itself outlived its timeout").toBe(false);
      } finally {
        if (pid !== undefined) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // Already stopped.
          }
        }
        rmSync(cwd, { recursive: true, force: true });
      }
    }, 20000);
});
