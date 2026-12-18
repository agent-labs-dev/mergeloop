// The programs `bundle.ts` builds for the images: each one file of Node that needs nothing beside
// it but Node's own modules, the same bytes each time, and the program its image runs. No Docker,
// so CI runs it with the pins.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bundle } from "../bundle.ts";

describe("the programs the images carry", () => {
  it("are each one file that imports only Node's own modules, the same bytes each time", async () => {
    const files = await bundle();
    expect(files.length).toBeGreaterThan(0);
    const first = files.map((f) => readFileSync(f));
    for (const [i, f] of (await bundle()).entries())
      expect(readFileSync(f).equals(first[i] ?? Buffer.alloc(0)), f).toBe(true);
    for (const text of first.map((b) => b.toString("utf8"))) {
      expect(text.startsWith("#!/usr/bin/env node\n")).toBe(true);
      const imported = [
        ...text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s*"([^"]+)"/g),
      ];
      expect(imported.length).toBeGreaterThan(0);
      for (const [, from] of imported) expect(from).toMatch(/^node:/);
      expect(text).not.toMatch(/\bimport\(\s*"(?!node:)/);
      expect(text).not.toMatch(/\brequire\(\s*"(?!node:)/);
    }
  }, 120_000);

  it("are the job program, which says its usage when given no mailbox", async () => {
    const [job] = await bundle();
    const r = spawnSync(process.execPath, [job ?? ""], { encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toBe("usage: mergeloop-job --remote <mailbox>\n");
  }, 120_000);
});
