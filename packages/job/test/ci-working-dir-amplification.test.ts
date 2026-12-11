import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Job from "../src/job.ts";

const runChecks = (yaml: string, heapMb?: number) => {
  const dir = mkdtempSync(join(tmpdir(), "ci-amp-test-"));
  try {
    mkdirSync(join(dir, ".github/workflows"), { recursive: true });
    writeFileSync(join(dir, ".github/workflows/a.yml"), yaml);
    const jobMod = new URL("../src/job.ts", import.meta.url).pathname;
    const t0 = performance.now();
    const res = spawnSync(
      process.execPath,
      [
        ...(heapMb === undefined ? [] : [`--max-old-space-size=${heapMb}`]),
        "--input-type=module",
        "-e",
        `import * as Job from ${JSON.stringify(jobMod)};
         const t0 = performance.now();
         const cmds = await Job.checksFromCi(${JSON.stringify(dir)});
         console.log(JSON.stringify({ cmds: cmds.length, ms: performance.now() - t0 }));`,
      ],
      { encoding: "utf8", timeout: 15_000 },
    );
    // The read's own time, not the Node's start: what the bound is about.
    const ms =
      res.status === 0
        ? (JSON.parse(res.stdout.trim()) as { ms: number }).ms
        : performance.now() - t0;
    return { status: res.status, signal: res.signal, ms, stdout: res.stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("checksFromCi bounds memory and time on working-directory amplification", () => {
  it("reads a 600 KiB workflow with a long default working-directory and many rejected steps within a 256 MiB heap", () => {
    const half = 300 * 1024;
    const step = "  - run: $(\n";
    const yaml = `on: pull_request\ndefaults:\n  working-directory: ${"A".repeat(half)}\n${step.repeat(Math.floor(half / step.length))}`;
    const res = runChecks(yaml, 256);
    expect(res.signal).toBeNull();
    expect(res.status).toBe(0);
    expect(res.ms).toBeLessThan(Job.CI_READ.ms);
    expect(JSON.parse(res.stdout.trim()).cmds).toBe(0);
  }, 30_000);

  it("reads a 200 KiB workflow with a long default working-directory and many duplicate steps within a 256 MiB heap", () => {
    const half = 100 * 1024;
    const step = "  - run: make\n";
    const yaml = `on: pull_request\ndefaults:\n  working-directory: ${"a".repeat(half)}\n${step.repeat(Math.floor(half / step.length))}`;
    const res = runChecks(yaml, 256);
    expect(res.signal).toBeNull();
    expect(res.status).toBe(0);
    expect(res.ms).toBeLessThan(Job.CI_READ.ms);
    expect(JSON.parse(res.stdout.trim()).cmds).toBe(1);
  }, 30_000);
});
