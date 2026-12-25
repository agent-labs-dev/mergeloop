import { join } from "node:path";
import { Budget, Group } from "@mergeloop/job";
import { expect, it } from "vitest";
import { Git, Trees } from "../src/index.ts";
import { plain, scratch } from "./support.ts";

it("stops cat-file's process group when the walk exceeds its path entry limit", async () => {
  const s = scratch();
  const repo = await Git.init(join(s.dir, "r.git"));
  const previous = new Set(Group.running());
  const objects = new Trees.Objects(repo);
  const groups = [...Group.running()].filter((g) => !previous.has(g));
  const git = (args: ReadonlyArray<string>, input?: string) =>
    plain(s.dir, ["--git-dir", repo.gitDir, ...args], input);
  try {
    const blob = git(["hash-object", "-w", "--stdin"], "x");
    const empty = git(["mktree"], "");
    const target = git(["mktree"], `100644 blob ${blob}\tfile\n`);
    await expect(
      Trees.diff(
        objects,
        empty,
        target,
        Budget.of("walk", { bytes: 1 << 20, entries: 2, ms: 60_000 }),
        () => {},
      ),
    ).rejects.toMatchObject({ bound: "entries" });
    expect(groups).toHaveLength(1);
    await expect.poll(() => groups.some((g) => Group.alive(g)), { timeout: 1000 }).toBe(false);
  } finally {
    await objects.close();
    s.done();
  }
});
