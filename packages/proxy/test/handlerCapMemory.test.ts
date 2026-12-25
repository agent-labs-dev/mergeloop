import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { nodeOk } from "./child.ts";

for (const stage of ["cap recording", "ticket withdrawal"])
  it(`counts retained request memory during ${stage}`, async ({ signal }) => {
    const out = await nodeOk(
      [
        "--expose-gc",
        "--experimental-transform-types",
        "--no-warnings",
        fileURLToPath(new URL("./heap/capMemory.ts", import.meta.url)),
        stage,
      ],
      { signal },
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
