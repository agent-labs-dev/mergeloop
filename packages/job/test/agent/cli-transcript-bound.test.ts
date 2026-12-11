import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Cli from "../../src/agent/cli.ts";

describe("Cli.stream bounds transcript size on disk", () => {
  it("writes no more than 64 MiB to transcript.jsonl when the CLI floods stdout", async () => {
    const d = mkdtempSync(join(tmpdir(), "cli-tcap-"));
    try {
      const transcript = join(d, "transcript.jsonl");
      await Cli.stream(
        {
          command: "python3",
          args: [
            "-c",
            'import os; line = b"{\\"a\\":\\"" + b"x"*65000 + b"\\"}\\n"\nwhile True:\n  try: os.write(1, line)\n  except OSError: break',
          ],
          cwd: d,
          env: { PATH: process.env.PATH ?? "" },
        },
        "fake-agent",
        1_000,
        transcript,
        () => undefined,
      );
      expect(statSync(transcript).size).toBeLessThanOrEqual(64 * 1024 * 1024);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }, 30_000);
});
