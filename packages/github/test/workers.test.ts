// Not in the Rust suite: `src` runs on Workers, so it uses no Node-only API. The first line is
// `tsconfig.json`, which compiles `src` with the DOM's types and no Node's; this is the second.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";

const files = (dir: string): Array<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
  );

const NODE_MODULES =
  "fs|path|os|util|crypto|child_process|net|http|https|stream|buffer|events|url|zlib|worker_threads|process|tls|dns";

const BANNED: ReadonlyArray<RegExp> = [
  /\bfrom\s+["']node:/,
  /\bimport\s*\(/,
  new RegExp(`\\bfrom\\s+["'](?:${NODE_MODULES})(?:/[^"']*)?["']`),
  new RegExp(`\\bimport\\s+["'](?:node:|(?:${NODE_MODULES})["'])`),
  /\brequire\s*\(/,
  /\bBuffer\b/,
  /\bprocess\b/,
  /\b__dirname\b|\b__filename\b/,
  /@effect\/platform-node/,
];

describe("workers", () => {
  it("srcUsesNoNodeOnlyApi", () => {
    const src = join(import.meta.dirname, "..", "src");
    for (const file of files(src)) {
      // Comments may name what the code avoids.
      const code = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      for (const banned of BANNED) {
        expect(banned.test(code), `${file}: ${banned}`).toBe(false);
      }
    }
  });

  it("theGuardCatchesEachForm", () => {
    for (const sample of [
      `import { readFileSync } from 'node:fs';`,
      `import * as fs from "fs";`,
      `const m = await import("node:crypto");`,
      `import 'crypto';`,
      `const fs = require("fs");`,
      `Buffer.from("a")`,
      `globalThis.process.env`,
      `import { join } from "path/posix";`,
    ]) {
      expect(
        BANNED.some((b) => b.test(sample)),
        sample,
      ).toBe(true);
    }
  });
});
