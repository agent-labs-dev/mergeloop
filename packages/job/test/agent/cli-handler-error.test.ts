import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "@effect/vitest";

it("rejects an event handler failure after stopping the CLI", () => {
  const dir = mkdtempSync(join(tmpdir(), "cli-handler-error-"));
  const pidFile = join(dir, "pid");
  const cli = new URL("../../src/agent/cli.ts", import.meta.url).href;
  // Isolate an uncaught event-listener exception so it cannot crash the test runner.
  const script = `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import * as Cli from ${JSON.stringify(cli)};
    await assert.rejects(Cli.stream({
      command: 'sh',
      args: ['-c', ${JSON.stringify(`echo $$ > ${pidFile}; echo '{}'; exec sleep 60`)}],
      env: { PATH: process.env.PATH },
      cwd: ${JSON.stringify(dir)},
    }, 'fake', 1000, ${JSON.stringify(join(dir, "transcript.jsonl"))}, () => {
      throw new Error('event handler failed');
    }), /event handler failed/);
    const pid = Number(readFileSync(${JSON.stringify(pidFile)}, 'utf8'));
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
  `;
  try {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: 5_000,
    });
    expect(result.status, result.stderr).toBe(0);
  } finally {
    if (existsSync(pidFile)) {
      try {
        process.kill(-Number(readFileSync(pidFile, "utf8")), "SIGKILL");
      } catch {
        // A correctly stopped run has already removed the group.
      }
    }
  }
});
