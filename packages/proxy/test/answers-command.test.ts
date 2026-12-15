import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { node } from "./child.ts";

it("the documented answer recorder command loads its dependencies on Node 24", async ({
  signal,
}) => {
  const entry = new URL("../record/answers.ts", import.meta.url);
  const source = readFileSync(entry, "utf8");
  const command = source.match(/PATH=<dir>:\$PATH node ([^\n]+)/)?.[1];
  expect(command).toBeDefined();

  // Load the recorder's real import graph, then stop before starting servers, deleting the
  // scratch directory, invoking CLIs or overwriting the saved recording.
  const hook = `
    import { registerHooks } from "node:module";
    registerHooks({
      load(url, context, nextLoad) {
        const loaded = nextLoad(url, context);
        if (url === ${JSON.stringify(entry.href)}) {
          return { ...loaded, source: "process.exit(0);\\n" + loaded.source };
        }
        return loaded;
      }
    });
  `;
  const result = await node(
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(hook)}`,
      ...(command ?? "").trim().split(/\s+/),
    ],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, NODE_OPTIONS: "" },
      signal,
    },
  );
  expect(result.status, result.stderr).toBe(0);
});

// Every command this package's files tell a reader to run (review on #506): each run as written,
// where it only reads and prints; else its import graph loaded the way the test above loads the
// recorder's, stopped before it starts servers, runs CLIs or writes. `pnpm test:sweeps` is the
// package's own script, run wherever the suite runs.
describe("every command the package documents runs on Node 24", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  /** The command `file`'s header documents after `lead`: its words, `[...]` and `&& ...` left out. */
  const documented = (file: string, lead: RegExp): Array<string> => {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    const line = source.split("\n").find((l) => lead.test(l));
    expect(line, file).toBeDefined();
    return (line ?? "")
      .replace(/^.*?\bnode /, "")
      .replace(/\s*&&.*$/, "")
      .replace(/`.*$/, "")
      .replace(/\[[^\]]*\]/g, "")
      .trim()
      .split(/\s+/);
  };
  const loaded = (cwd: string, entry: string, argv: Array<string>, signal: AbortSignal) => {
    const href = new URL(`file://${entry}`).href;
    const hook = `
      import { registerHooks } from "node:module";
      registerHooks({
        load(url, context, nextLoad) {
          const loaded = nextLoad(url, context);
          if (url === ${JSON.stringify(href)}) return { ...loaded, source: "process.exit(0);\\n" + loaded.source };
          return loaded;
        }
      });
    `;
    return node(["--import", `data:text/javascript,${encodeURIComponent(hook)}`, ...argv], {
      cwd,
      env: { ...process.env, NODE_OPTIONS: "" },
      signal,
    });
  };

  for (const [file, lead] of [
    ["record/answers.ts", /PATH=<dir>:\$PATH node /],
    ["record/record.ts", /PATH=<dir>:\$PATH node /],
    ["record/derive.ts", /^\/\/\s+node record\/derive\.ts/],
  ] as const)
    it(`${file}: its import graph loads as documented`, async ({ signal }) => {
      const argv = documented(file, lead);
      expect(argv.at(-1)).toBe(file);
      const r = await loaded(root, `${root}${file}`, argv, signal);
      expect([r.status, r.stderr]).toEqual([0, ""]);
    });

  it("test/heap/measure.ts: runs as documented, in its own directory, and prints its measure", async ({
    signal,
  }) => {
    const argv = documented("test/heap/measure.ts", /`node --expose-gc/);
    expect(argv.slice(0, 3)).toEqual([
      "--expose-gc",
      "--experimental-transform-types",
      "measure.ts",
    ]);
    const r = await node([...argv.slice(0, 3), "channels", "4", "64"], {
      cwd: `${root}test/heap`,
      env: { ...process.env, NODE_OPTIONS: "" },
      signal,
    });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "")).toMatchObject({
      kind: "channels",
    });
  });
});
