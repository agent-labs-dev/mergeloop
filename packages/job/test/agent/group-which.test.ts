// The one lookup of what a command runs is Node's spawn's own, over every shape a PATH can take:
// for each, what `Group.which` finds is what Node's spawn runs, and where Node finds nothing, it
// refuses as Node does. Each place a command could be found holds a script of the same name that
// says which it is.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Group from "../../src/agent/group.ts";

const NAME = "mergeloop-which-probe";

describe("which", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "which-")));
  const cwd = join(root, "cwd");
  const place = (dir: string, runnable = true) => {
    mkdirSync(dir, { recursive: true });
    const f = join(dir, NAME);
    writeFileSync(f, `#!/bin/sh\necho ${dir}\n`);
    chmodSync(f, runnable ? 0o755 : 0o644);
  };
  for (const d of ["cwd", "cwd/rel", "cwd/sub", "abs", "other"]) place(join(root, d));
  place(join(root, "denied"), false);
  mkdirSync(join(root, "empty"), { recursive: true });
  // A directory of the name: found, it may not be run.
  mkdirSync(join(root, "dir", NAME), { recursive: true });
  const abs = join(root, "abs");
  const PATHS: ReadonlyArray<string | undefined> = [
    undefined,
    "",
    `:${abs}`,
    `${abs}:`,
    `${join(root, "empty")}::${abs}`,
    "rel",
    "./rel",
    `${join(root, "empty")}:rel`,
    `${join(root, "denied")}:${abs}`,
    join(root, "denied"),
    `${join(root, "dir")}:${abs}`,
    join(root, "dir"),
    join(root, "empty"),
    `${abs}:${join(root, "other")}`,
  ];
  const FILES = [NAME, `./${NAME}`, `sub/${NAME}`, join(root, "other", NAME), "./missing"];
  /** What Node's spawn runs, in `cwd` with `PATH`: the place it says, or its error's code. */
  const nodeRuns = (file: string, path: string | undefined) => {
    const r = spawnSync(file, [], {
      cwd,
      env: path === undefined ? {} : { PATH: path },
      encoding: "utf8",
    });
    return r.error !== undefined
      ? (r.error as NodeJS.ErrnoException).code
      : realpathSync(r.stdout.trim());
  };
  for (const file of FILES)
    for (const path of PATHS)
      it(`finds ${file} on ${path === undefined ? "no PATH" : JSON.stringify(path)} as Node's spawn runs it`, () => {
        const ours = Group.which(file, path, cwd);
        const theirs = nodeRuns(file, path);
        if ("found" in ours) expect(realpathSync(join(ours.found, ".."))).toBe(theirs);
        else expect(ours.refused).toBe(theirs);
      });
  it("leaves nothing behind", () => {
    rmSync(root, { recursive: true, force: true });
  });
});
