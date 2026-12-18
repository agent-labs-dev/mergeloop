// The programs the images carry, each built to one file of Node with nothing beside it: from the
// repository's own source and its installed, lockfile-pinned packages, on this machine, with no
// network. The image's build copies the file in; `pnpm bundle` makes it, and the images' tests make
// it before they build.
// The entry's own `#!` line stays the file's first.
import { chmodSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * The repository's root, the build's own: what the file says of its modules is said from here,
 * never from wherever the build was run, so the same source gives the same bytes from anywhere.
 */
const ROOT = at("../../");

/** Each program: its entry in the repository, and the file in this build context it becomes. */
export const PROGRAMS: ReadonlyArray<{ readonly entry: string; readonly file: string }> = [
  { entry: "../job/src/main.ts", file: "jobbox/program/mergeloop-job.mjs" },
  { entry: "../publisher/src/main.ts", file: "publisher/program/mergeloop-publisher.mjs" },
];

/**
 * Builds the program at `entry` into one executable file at `file`, each an absolute path. What
 * was at `file` goes first; an import that does not resolve, or a file that would import anything
 * but Node's own modules, fails the build and leaves no file: a program that cannot run is never
 * made, to be copied into an image.
 */
export const bundleOne = async (entry: string, file: string): Promise<void> => {
  rmSync(file, { force: true });
  try {
    const out = await build({
      input: entry,
      cwd: ROOT,
      platform: "node",
      logLevel: "warn",
      onwarn: (w, warn) => {
        if (w.code === "UNRESOLVED_IMPORT") throw new Error(w.message);
        warn(w);
      },
      output: { file, format: "esm", codeSplitting: false },
    });
    for (const c of out.output)
      if (c.type === "chunk")
        for (const from of [...c.imports, ...c.dynamicImports])
          if (!from.startsWith("node:")) throw new Error(`${file} would import ${from}`);
  } catch (e) {
    rmSync(file, { force: true });
    throw e;
  }
  chmodSync(file, 0o755);
};

/** Builds every program; the files it wrote. */
export const bundle = async (): Promise<ReadonlyArray<string>> => {
  for (const p of PROGRAMS) await bundleOne(at(p.entry), at(p.file));
  return PROGRAMS.map((p) => at(p.file));
};

if (import.meta.main) for (const f of await bundle()) console.log(f);
