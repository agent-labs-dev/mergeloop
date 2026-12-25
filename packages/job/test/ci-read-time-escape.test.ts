import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Budget from "../src/budget.ts";
import * as Job from "../src/job.ts";

describe("checksFromCi enforces CI_READ time bound", () => {
  it("fails with Spent when given an already-expired budget on an empty workflows dir", async () => {
    const d = mkdtempSync(join(tmpdir(), "ci-exp-"));
    try {
      mkdirSync(join(d, ".github/workflows"), { recursive: true });
      const expired = Budget.of(
        "reading the CI's workflows",
        Job.CI_READ,
        performance.now() - 20_000,
      );
      await expect(Job.checksFromCi(d, undefined, expired)).rejects.toThrow(Budget.Spent);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("does not exceed CI_READ's 10s time bound or succeed past it on a 140 KiB workflow", async () => {
    const d = mkdtempSync(join(tmpdir(), "ci-quad-"));
    try {
      mkdirSync(join(d, ".github/workflows"), { recursive: true });
      const yaml = `on: pull_request\njobs:\n  t:\n    steps:\n      - run: |\n          ${"a#".repeat(70_000)}\n`;
      writeFileSync(join(d, ".github/workflows/a.yml"), yaml);
      const t0 = performance.now();
      let spent = false;
      try {
        await Job.checksFromCi(d);
      } catch (e) {
        if (e instanceof Budget.Spent) spent = true;
        else throw e;
      }
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThanOrEqual(Job.CI_READ.ms);
      if (elapsedMs > Job.CI_READ.ms) expect(spent).toBe(true);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }, 60_000);
});
