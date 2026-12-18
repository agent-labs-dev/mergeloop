// The programs `bundle.ts` builds for the images: each one file of Node that needs nothing beside
// it but Node's own modules, the same bytes each time, and the program its image runs. No Docker,
// so CI runs it with the pins.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAst } from "rolldown/parseAst";
import { describe, expect, it } from "vitest";
import { bundle, bundleOne } from "../bundle.ts";

const BUNDLER = fileURLToPath(new URL("../bundle.ts", import.meta.url));
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/**
 * Every module the program names to load, read from its parsed code, never its comments: each
 * `import` and `export … from`, each `import()` and `require()` wherever it sits, a branch that
 * never runs included; one whose name is not a plain string is named `?`.
 */
const named = (text: string): ReadonlyArray<string> => {
  const found: Array<string> = [];
  const nameOf = (node: unknown) => {
    const n = node as {
      type?: string;
      value?: unknown;
      quasis?: Array<{ value: { cooked: string } }>;
      expressions?: Array<unknown>;
    };
    if (n?.type === "Literal" && typeof n.value === "string") return n.value;
    if (n?.type === "TemplateLiteral" && n.expressions?.length === 0)
      return n.quasis?.[0]?.value.cooked ?? "?";
    return "?";
  };
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n);
      return;
    }
    const n = node as Record<string, unknown> & { type?: string };
    if (
      n.type === "ImportDeclaration" ||
      ((n.type === "ExportNamedDeclaration" || n.type === "ExportAllDeclaration") && n.source)
    )
      found.push(nameOf(n.source));
    if (n.type === "ImportExpression") found.push(nameOf(n.source));
    if (
      n.type === "CallExpression" &&
      (n.callee as { type?: string; name?: string })?.type === "Identifier" &&
      (n.callee as { name?: string }).name === "require"
    )
      found.push(nameOf((n.arguments as Array<unknown>)[0]));
    for (const v of Object.values(n)) walk(v);
  };
  // The `#!` line is the runtime's, not the program's.
  walk(parseAst(text.replace(/^#!.*\n/, "\n")));
  return found;
};

describe("the programs the images carry", () => {
  it("are each one file that imports only Node's own modules, the same bytes each time", async () => {
    // Made runnable by the build itself, whatever mode a file there had before.
    for (const f of await bundle()) chmodSync(f, 0o644);
    const files = await bundle();
    expect(files.length).toBeGreaterThan(0);
    const first = files.map((f) => readFileSync(f));
    for (const [i, f] of (await bundle()).entries())
      expect(readFileSync(f).equals(first[i] ?? Buffer.alloc(0)), f).toBe(true);
    for (const text of first.map((b) => b.toString("utf8"))) {
      expect(text.startsWith("#!/usr/bin/env node\n")).toBe(true);
      const imported = named(text);
      expect(imported.length).toBeGreaterThan(0);
      for (const from of imported) expect(from).toMatch(/^node:/);
      // Nothing of the machine it was built on: no absolute path, nothing of the home directory.
      expect(text).not.toContain(ROOT);
      expect(text).not.toContain(homedir());
    }
    for (const f of files) expect(statSync(f).mode & 0o777, f).toBe(0o755);
  }, 120_000);

  it("would be told apart if they named any other module, in any quote or branch", () => {
    expect(named('import a from "node:fs";\nimport("node:os");')).toEqual(["node:fs", "node:os"]);
    for (const slipped of [
      "import x from 'effect';",
      "if (false) require(`left-pad`);",
      'export * from "y";',
      "const m = 'z'; import(m);",
    ])
      expect(
        named(slipped).every((n) => n.startsWith("node:")),
        slipped,
      ).toBe(false);
    // A comment is no load.
    expect(named('/* import { a } from "effect" */\nexport {};')).toEqual([]);
  });

  it("are the same bytes whichever directory the build is run from", async () => {
    const files = await bundle();
    const runs = [ROOT, "/"].map((cwd) => {
      // Gone first: what is read after is what this run built.
      for (const f of files) rmSync(f, { force: true });
      const r = spawnSync(process.execPath, [BUNDLER], { cwd, encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      return files.map((f) => readFileSync(f));
    });
    expect(runs[0]?.length).toBe(2);
    for (const [i, f] of files.entries())
      expect(runs[0]?.[i]?.equals(runs[1]?.[i] ?? Buffer.alloc(0)), f).toBe(true);
  }, 120_000);

  it("are the job program, which says its usage when given no mailbox", async () => {
    const [job] = await bundle();
    const r = spawnSync(process.execPath, [job ?? ""], { encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toBe("usage: mergeloop-job --remote <mailbox>\n");
  }, 120_000);

  it("are the Publisher's program, which says its usage when given no mailbox", async () => {
    const [, publisher] = await bundle();
    const r = spawnSync(process.execPath, [publisher ?? ""], { encoding: "utf8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toBe("usage: mergeloop-publisher --remote <mailbox> [--work <dir>]\n");
  }, 120_000);

  it("are never made from an entry with an import that does not resolve, or of anything but Node's own: the build fails, no file left", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mergeloop-bundle-"));
    try {
      const entry = join(dir, "entry.ts");
      writeFileSync(entry, 'import { x } from "@mergeloop/not-a-package";\nconsole.log(x);\n');
      const file = join(dir, "program.mjs");
      // A file from an earlier build is no program of this one's.
      writeFileSync(file, "an earlier build\n");
      await expect(bundleOne(entry, file)).rejects.toThrow(
        "[UNRESOLVED_IMPORT] Could not resolve '@mergeloop/not-a-package'",
      );
      expect(existsSync(file)).toBe(false);
      // One that resolves, to a module of Node's named without `node:`: refused once built.
      const builtin = join(dir, "builtin.ts");
      writeFileSync(builtin, 'import fs from "fs";\nconsole.log(fs.existsSync("/"));\n');
      writeFileSync(file, "an earlier build\n");
      await expect(bundleOne(builtin, file)).rejects.toThrow(`${file} would import fs`);
      expect(existsSync(file)).toBe(false);
      // From the command line too: the build ends non-zero, with no file.
      const cli = join(dir, "cli.ts");
      writeFileSync(
        cli,
        `import { bundleOne } from ${JSON.stringify(join(ROOT, "packages/images/bundle.ts"))};\nawait bundleOne(${JSON.stringify(entry)}, ${JSON.stringify(file)});\n`,
      );
      const r = spawnSync(process.execPath, [cli], { encoding: "utf8" });
      expect(r.status).not.toBe(0);
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
