import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

for (const stage of ["cap recording", "ticket withdrawal"])
  it(`counts retained request memory during ${stage}`, () => {
    const out = execFileSync(
      process.execPath,
      [
        "--expose-gc",
        "--experimental-transform-types",
        "--no-warnings",
        fileURLToPath(new URL("./heap/capMemory.ts", import.meta.url)),
        stage,
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    const m = JSON.parse(out.trim()) as {
      stage: string;
      waiting: boolean;
      counted: number;
      retained: number;
    };
    expect([m.stage, m.waiting]).toEqual([stage, true]);
    expect(m.retained).toBeLessThanOrEqual(m.counted + 1024 * 1024);
  });
