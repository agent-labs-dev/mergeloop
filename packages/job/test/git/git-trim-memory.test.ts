import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";

describe("Git.commitMessage memory under OUTPUT_MAX", () => {
  it("reads a 15.5 MiB commit message (< Git.OUTPUT_MAX) within a 256 MiB V8 heap", () => {
    const repo = mkdtempSync(join(tmpdir(), "git-trim-mem-"));
    try {
      const g = (...args: ReadonlyArray<string>) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
          cwd: repo,
        });
      g("init", "-q", "-b", "main");
      writeFileSync(join(repo, "f"), "hi\n");
      g("add", "f");
      const msg = join(repo, ".msg");
      const size = Math.floor(15.5 * 1024 * 1024);
      writeFileSync(msg, `${"x".repeat(size)}\n`);
      g("commit", "-q", "-F", msg);
      rmSync(msg);

      const gitMod = new URL("../../src/git/git.ts", import.meta.url).pathname;
      const out = execFileSync(
        process.execPath,
        [
          "--max-old-space-size=256",
          "--input-type=module",
          "-e",
          `import * as Git from ${JSON.stringify(gitMod)};
           const m = await Git.commitMessage(${JSON.stringify(repo)}, "HEAD");
           console.log(JSON.stringify({ len: m.length }));`,
        ],
        { encoding: "utf8" },
      );
      expect(JSON.parse(out.trim())).toEqual({ len: size });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
    // A commit of 15.5 MiB and a Node of its own: past the default timeout under load.
  }, 60_000);
});
