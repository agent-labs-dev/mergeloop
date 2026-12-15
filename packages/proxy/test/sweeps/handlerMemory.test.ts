// At every stage a call can wait in, what it retains of its request is at most what `Bodies`
// counts for it, plus room for the runtime (review on #505): a fresh process per stage
// (`heap/handlerStages.ts`), its heap measured after collection.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const STAGES = [
  "a body slot",
  "the credential",
  "admission",
  "the last access read",
  "the upstream fetch",
  "the answer streaming",
];

describe("a call retains no more of its request than is counted, wherever it waits", () => {
  for (const stage of STAGES)
    it(stage, () => {
      const out = execFileSync(
        process.execPath,
        [
          "--expose-gc",
          "--experimental-transform-types",
          "--no-warnings",
          fileURLToPath(new URL("../heap/handlerStages.ts", import.meta.url)),
          stage,
        ],
        { encoding: "utf8", timeout: 30_000 },
      );
      const m = JSON.parse(out.trim()) as {
        stage: string;
        waiting: boolean;
        counted: number;
        retained: number;
        length: number;
      };
      console.log(JSON.stringify(m));
      expect([m.stage, m.waiting]).toEqual([stage, true]);
      expect(m.retained).toBeLessThanOrEqual(m.counted + 1024 * 1024);
    });
});
