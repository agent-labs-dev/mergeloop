import { join } from "node:path";
import { Budget } from "@mergeloop/job";
import { expect, it } from "vitest";
import { Git, Trees } from "../src/index.ts";
import { plain, scratch } from "./support.ts";

it("preserves a leading U+FEFF in filenames and directory names", async () => {
  const s = scratch();
  const repo = await Git.init(join(s.dir, "r.git"));
  const objects = new Trees.Objects(repo);
  const git = (args: ReadonlyArray<string>, input?: string) =>
    plain(s.dir, ["--git-dir", repo.gitDir, ...args], input);
  const tree = (input = "") => git(["mktree"], input);
  try {
    const blob = git(["hash-object", "-w", "--stdin"], "x");
    const sub = tree(`100644 blob ${blob}\tfile\n`);
    const target = tree(
      `100644 blob ${blob}\tfile\n100644 blob ${blob}\t\uFEFFfile\n040000 tree ${sub}\t\uFEFFdir\n`,
    );
    const listed = git(["diff-tree", "-r", "--raw", "--no-renames", "-z", tree(), target])
      .split("\0")
      .filter((_, i) => i % 2 === 1);
    expect(listed).toEqual(["file", "\uFEFFdir/file", "\uFEFFfile"]);
    const found: Array<string> = [];
    await Trees.diff(
      objects,
      tree(),
      target,
      Budget.of("walk", { bytes: 1 << 20, entries: 1000, ms: 60_000 }),
      (c) => found.push(c.path),
    );
    expect(found).toEqual(listed);
  } finally {
    await objects.close();
    s.done();
  }
});
