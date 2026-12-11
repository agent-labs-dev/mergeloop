import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Cli from "../../src/agent/cli.ts";

describe("Cli.stream holds transcript.jsonl to OUTPUT_MAX bytes on invalid UTF-8", () => {
  it("writes no more than OUTPUT_MAX + 1 bytes to transcript.jsonl when stdout prints 64 MiB of 0xFF", async () => {
    const d = mkdtempSync(join(tmpdir(), "cli-utf8-"));
    try {
      const transcript = join(d, "transcript.jsonl");
      await Cli.stream(
        {
          command: "python3",
          args: [
            "-c",
            'import os\nline = b"\\xff" * 65535 + b"\\n"\nfor _ in range(1024):\n  v = memoryview(line)\n  while v: v = v[os.write(1, v):]',
          ],
          cwd: d,
          env: { PATH: process.env.PATH ?? "" },
        },
        "fake-agent",
        30_000,
        transcript,
        () => undefined,
      );
      expect(statSync(transcript).size).toBeLessThanOrEqual(Cli.OUTPUT_MAX + 1);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }, 60_000);

  it("writes no more than OUTPUT_MAX + 1 bytes when a multi-byte character is cut at OUTPUT_MAX", async () => {
    const d = mkdtempSync(join(tmpdir(), "cli-utf8-cut-"));
    try {
      const transcript = join(d, "transcript.jsonl");
      await Cli.stream(
        {
          command: "python3",
          args: [
            "-c",
            `import os
rem = ${Cli.OUTPUT_MAX} - 1
line = b"a" * 65535 + b"\\n"
while rem >= len(line):
  rem -= os.write(1, line)
b = b"a" * rem + b"\\xe2"
v = memoryview(b)
while v: v = v[os.write(1, v):]`,
          ],
          cwd: d,
          env: { PATH: process.env.PATH ?? "" },
        },
        "fake-agent",
        30_000,
        transcript,
        () => undefined,
      );
      expect(statSync(transcript).size).toBeLessThanOrEqual(Cli.OUTPUT_MAX + 1);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }, 60_000);
});
