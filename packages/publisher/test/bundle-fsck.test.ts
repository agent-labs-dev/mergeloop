// A bundle's import checks every object with the Publisher's fsck severities, on any git it runs
// on: git 2.47 does not apply them to a fetch from a bundle, so the import runs `index-pack` with
// them itself.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Bundle, Git } from "../src/index.ts";
import { plain, scratch } from "./support.ts";

/** A bundle of one commit whose tree is `entry` (its mode and name) naming `blob`, or a new one. */
const bundleOf = (dir: string, entry: string, blob?: string) => {
  const source = join(dir, "source.git");
  plain(dir, ["init", "-q", "--bare", source]);
  const b = blob ?? plain(source, ["hash-object", "-w", "--stdin"], "payload");
  // mktree normalizes modes, so write the malformed tree's bytes directly.
  const tree = plain(
    source,
    ["hash-object", "--literally", "-w", "-t", "tree", "--stdin"],
    Buffer.concat([Buffer.from(`${entry}\0`), Buffer.from(b, "hex")]),
  );
  const commit = plain(source, ["commit-tree", tree, "-m", "bad"]);
  const bundle = join(dir, "result.bundle");
  // Its pack of the commit and the tree, the header written by hand: git bundles nothing whose
  // objects it does not all hold.
  const pack = spawnSync("git", ["--git-dir", source, "pack-objects", "--stdout", "-q"], {
    // The blob too, unless the test names one that is nowhere.
    input: `${commit}\n${tree}\n${blob === undefined ? `${b}\n` : ""}`,
  }).stdout;
  writeFileSync(
    bundle,
    Buffer.concat([Buffer.from(`# v2 git bundle\n${commit} refs/heads/result\n\n`), pack]),
  );
  return bundle;
};

const imported = async (entry: string, blob?: string) => {
  const s = scratch();
  try {
    const bundle = bundleOf(s.dir, entry, blob);
    const repo = await Git.init(join(s.dir, "destination.git"));
    return await Bundle.importBundle(repo, bundle, 1);
  } finally {
    s.done();
  }
};

// As the queue's reviewer wrote it, but for its last call: the import, not a fetch, which the
// import no longer makes.
it("rejects a bundle containing a tree with a bad file mode", async () => {
  await expect(imported("100664 file")).rejects.toThrow(/badFilemode|bad file modes/);
});

it("rejects a bundle containing a tree with a `.git` entry", async () => {
  await expect(imported("100644 .git")).rejects.toThrow(/hasDotgit/);
});

it("rejects a bundle whose tree names an object it does not hold, nor the repository", async () => {
  await expect(imported("100644 file", "07".repeat(20))).rejects.toThrow(/expected object/);
});

it("imports a bundle of a sound tree, so the three above fail for their fault alone", async () => {
  expect(await imported("100644 file")).toMatch(/^[0-9a-f]{40}$/);
});
