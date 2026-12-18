// The programs the images carry, each built to one file of Node with nothing beside it: from the
// repository's own source and its installed, lockfile-pinned packages, on this machine, with no
// network. The image's build copies the file in; `pnpm bundle` makes it, and the images' tests make
// it before they build.
// The entry's own `#!` line stays the file's first.
import { chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/** Each program: its entry in the repository, and the file in this build context it becomes. */
export const PROGRAMS: ReadonlyArray<{ readonly entry: string; readonly file: string }> = [
  { entry: "../job/src/main.ts", file: "jobbox/program/mergeloop-job.mjs" },
];

/** Builds every program; the files it wrote. */
export const bundle = async (): Promise<ReadonlyArray<string>> => {
  for (const p of PROGRAMS) {
    await build({
      input: at(p.entry),
      platform: "node",
      logLevel: "warn",
      output: {
        file: at(p.file),
        format: "esm",
        codeSplitting: false,
      },
    });
    chmodSync(at(p.file), 0o755);
  }
  return PROGRAMS.map((p) => at(p.file));
};

if (import.meta.main) for (const f of await bundle()) console.log(f);
