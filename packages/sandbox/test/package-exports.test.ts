import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";

describe("the sandbox package's exports", () => {
  it("points each advertised entry point at a file in the package", () => {
    const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    for (const [name, target] of Object.entries(manifest.exports as Record<string, string>)) {
      expect(existsSync(new URL(`../${target}`, import.meta.url)), name).toBe(true);
    }
  });
});

// Beyond the exports: every path the manifest and the configs name, and every project a script
// runs, is in the package at this head.
describe("the sandbox package's manifest and configs", () => {
  const at = (path: string) => new URL(`../${path}`, import.meta.url);
  const manifest = JSON.parse(readFileSync(at("package.json"), "utf8")) as {
    scripts: Record<string, string>;
    files?: Array<string>;
  };
  const vitest = readFileSync(at("vitest.config.ts"), "utf8");
  const tsconfig = JSON.parse(readFileSync(at("tsconfig.json"), "utf8")) as {
    extends?: string;
    include?: Array<string>;
  };

  it("runs, in each script, only projects the vitest config has, and only files that exist", () => {
    const projects = [...vitest.matchAll(/name: "([^"]+)"/g)].map((m) => m[1]);
    for (const [name, command] of Object.entries(manifest.scripts)) {
      for (const m of command.matchAll(/--project[ =](\S+)/g))
        expect(projects, `${name}: --project ${m[1]}`).toContain(m[1]);
      for (const word of command.split(/\s+/))
        if (/\.(ts|mts|mjs|js|json)$/.test(word))
          expect(existsSync(at(word)), `${name}: ${word}`).toBe(true);
    }
  });

  it("names, in `files`, only paths that exist", () => {
    for (const path of manifest.files ?? []) expect(existsSync(at(path)), path).toBe(true);
  });

  it("names, in the vitest config, setup files that exist and test paths that hold a test", () => {
    for (const m of vitest.matchAll(/globalSetup: \[([^\]]*)\]/g))
      for (const path of m[1]?.match(/"([^"]+)"/g) ?? [])
        expect(existsSync(at(path.slice(1, -1))), path).toBe(true);
    for (const m of vitest.matchAll(/include: (?:sweeps \? )?\[([^\]]*)\]/g))
      for (const glob of m[1]?.match(/"([^"]+)"/g) ?? []) {
        const dir = glob.slice(1, -1).split("/**")[0] as string;
        expect(existsSync(at(dir)), glob).toBe(true);
      }
  });

  it("names, in the TypeScript config, a base and include paths that exist", () => {
    if (tsconfig.extends !== undefined)
      expect(existsSync(at(tsconfig.extends)), "extends").toBe(true);
    for (const path of tsconfig.include ?? []) expect(existsSync(at(path)), path).toBe(true);
  });
});
