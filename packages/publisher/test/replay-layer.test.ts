// A stack layer's replay, against real histories built here, each case held to what
// `git rebase --onto <onto> <upstream> <head>` does with the same history on a copy: the layer's own
// commits (`upstream..head`) put onto the layer below as its rebase left it. Where the replay is
// not sure it says conflict; it never says clean where the rebase conflicts.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Git from "../src/git.ts";
import { type Replayed, replay } from "../src/replay.ts";
import { plain, scratch } from "./support.ts";

let s: ReturnType<typeof scratch>;
let w: string;
beforeEach(() => {
  s = scratch();
  w = join(s.dir, "w");
  mkdirSync(w);
  plain(w, ["init", "-q", "-b", "main"]);
});
afterEach(() => s.done());

/** Files written (`null` removes one) on `from`, committed: the new commit. */
const commit = (from: string | null, message: string, files: Record<string, string | null>) => {
  if (from !== null) plain(w, ["checkout", "-q", "--detach", from]);
  for (const [path, text] of Object.entries(files)) {
    if (text === null) rmSync(join(w, path));
    else writeFileSync(join(w, path), text);
  }
  plain(w, ["add", "-A"]);
  plain(w, ["commit", "-q", "--allow-empty", "-m", message]);
  return kept(plain(w, ["rev-parse", "HEAD"]));
};

/** `sha`, kept under a ref of its own, for the Publisher's repository to fetch. */
const kept = (sha: string) => {
  plain(w, ["update-ref", `refs/keep/${sha}`, sha]);
  return sha;
};

/** `git rebase -q --onto onto upstream` from `head`: its tree and subjects, or a conflict. */
const rebasedOnto = (onto: string, upstream: string, head: string) => {
  plain(w, ["checkout", "-q", "--detach", head]);
  const r = spawnSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "rebase", "-q", "--onto", onto, upstream],
    {
      cwd: w,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_COMMITTER_NAME: "R",
        GIT_COMMITTER_EMAIL: "r@example.com",
      },
    },
  );
  if (r.status !== 0) {
    plain(w, ["rebase", "--abort"]);
    return "conflict" as const;
  }
  const result = kept(plain(w, ["rev-parse", "HEAD"]));
  return {
    head: result,
    tree: plain(w, ["rev-parse", `${result}^{tree}`]),
    subjects: plain(w, ["log", "--reverse", "--format=%s", `${onto}..${result}`]),
  };
};

/** The Publisher's repository, holding all of `w`'s history. */
const bare = async () => {
  const repo = await Git.init(join(s.dir, `bare-${Math.random().toString(36).slice(2)}.git`));
  plain(s.dir, ["--git-dir", repo.gitDir, "fetch", "-q", w, "+refs/*:refs/*"]);
  return repo;
};

const layerOf = (onto: string, upstream: string, head: string) =>
  ({ head, onto, upstream, update: "rebase" }) as const;

/** The replay's result as the rebase's is compared: its tree and subjects. */
const shape = (repo: Git.Repo, r: Replayed) => {
  if (r._tag !== "Clean") return r._tag === "Conflict" ? ("conflict" as const) : r._tag;
  return {
    tree: plain(s.dir, ["--git-dir", repo.gitDir, "rev-parse", `${r.head}^{tree}`]),
    subjects: r.commits.map((c) => c.message.split("\n")[0]).join("\n"),
  };
};

/** A trunk moved past the stack's base, and layer 1 on the base: its head, and layer 1 rebased. */
const stack = () => {
  const base = commit(null, "base", { "a.txt": "a\n", "shared.txt": "1\n2\n3\n4\n5\n" });
  const trunk = commit(base, "trunk", { "t.txt": "t\n" });
  const l1 = commit(base, "layer 1", { "one.txt": "1\n" });
  const g1 = rebasedOnto(trunk, base, l1);
  if (g1 === "conflict") throw new Error("layer 1 conflicts");
  return { base, trunk, l1, g1: g1.head };
};

describe("a stack layer's replay, as git rebase --onto", () => {
  it("is clean where it is: the layer's own commits onto the layer below rebased", async () => {
    const { l1, g1 } = stack();
    const c1 = commit(l1, "layer 2 a", { "two.txt": "2\n" });
    const l2 = commit(c1, "layer 2 b", { "shared.txt": "1\n2\n3\n4\nfive\n" });
    const repo = await bare();
    const r = await replay(repo, layerOf(g1, l1, l2));
    expect(r).toMatchObject({ _tag: "Clean", replayed: 2 });
    expect(shape(repo, r)).toEqual(withoutHead(rebasedOnto(g1, l1, l2)));
  });

  it("conflicts where the layer below's new content conflicts with the layer's", async () => {
    const { l1, trunk } = stack();
    // The layer below, rebased, holds other content where the layer changes it.
    const g1 = commit(trunk, "layer 1", { "one.txt": "one, resolved\n" });
    const l2 = commit(l1, "layer 2", { "one.txt": "1, changed\n" });
    const repo = await bare();
    expect(rebasedOnto(g1, l1, l2)).toBe("conflict");
    expect(shape(repo, await replay(repo, layerOf(g1, l1, l2)))).toBe("conflict");
  });

  it("drops a commit the layer below now holds, as the rebase does, and is empty with nothing left", async () => {
    const { l1, trunk } = stack();
    // The layer below took in the change of the layer's first commit.
    const g1 = commit(trunk, "layer 1", { "one.txt": "1\n", "c.txt": "c\n" });
    const c1 = commit(l1, "layer 2 c", { "c.txt": "c\n" });
    const l2 = commit(c1, "layer 2 d", { "d.txt": "d\n" });
    const repo = await bare();
    const r = await replay(repo, layerOf(g1, l1, l2));
    expect(r).toMatchObject({ _tag: "Clean", replayed: 1 });
    expect(shape(repo, r)).toEqual(withoutHead(rebasedOnto(g1, l1, l2)));
    // Every commit of it held below: the rebase leaves nothing of the layer.
    const git = rebasedOnto(g1, l1, c1);
    expect(git !== "conflict" && git.head).toBe(g1);
    expect(await replay(repo, layerOf(g1, l1, c1))).toEqual({ _tag: "Empty" });
  });

  it("refuses a layer that holds a merge commit, which the rebase would flatten", async () => {
    const { l1, g1 } = stack();
    const side = commit(l1, "side", { "side.txt": "s\n" });
    const c1 = commit(l1, "layer 2", { "two.txt": "2\n" });
    plain(w, ["checkout", "-q", "--detach", c1]);
    plain(w, ["merge", "-q", "--no-ff", "-m", "merge side", side]);
    const l2 = kept(plain(w, ["rev-parse", "HEAD"]));
    const repo = await bare();
    expect(rebasedOnto(g1, l1, l2)).not.toBe("conflict");
    expect(await replay(repo, layerOf(g1, l1, l2))).toEqual({
      _tag: "Conflict",
      why: "a merge commit",
    });
  });

  it("looks for a path moved away on the layer below as rebased, not on the trunk", async () => {
    const { l1, trunk } = stack();
    // The layer below's rebase left `one.txt` under another name.
    const g1 = commit(trunk, "layer 1", { "uno.txt": "1\n" });
    const l2 = commit(l1, "layer 2", { "one.txt": "1\n1b\n" });
    const repo = await bare();
    expect(await replay(repo, layerOf(g1, l1, l2))).toEqual({
      _tag: "Conflict",
      why: "the trunk moved one.txt",
    });
  });

  it("is up to date where the layer below did not move: its own head, nothing created", async () => {
    const { l1 } = stack();
    const l2 = commit(l1, "layer 2", { "two.txt": "2\n" });
    const repo = await bare();
    const git = rebasedOnto(l1, l1, l2);
    expect(git !== "conflict" && git.head).toBe(l2);
    expect(await replay(repo, layerOf(l1, l1, l2))).toEqual({
      _tag: "Clean",
      head: l2,
      replayed: 0,
      commits: [],
    });
  });

  it("is not up to date where it only sits on what it goes onto: the layer below's commits go", async () => {
    const { base, l1 } = stack();
    // The layer below left nothing of itself: the layer goes onto the base it started from.
    const l2 = commit(l1, "layer 2", { "two.txt": "2\n" });
    const repo = await bare();
    const r = await replay(repo, layerOf(base, l1, l2));
    expect(r).toMatchObject({ _tag: "Clean", replayed: 1 });
    expect(shape(repo, r)).toEqual(withoutHead(rebasedOnto(base, l1, l2)));
  });

  it("replays three layers in a row, each onto the one below's result, as three rebases do", async () => {
    const { base, trunk, l1 } = stack();
    const l2 = commit(l1, "layer 2", { "two.txt": "2\n", "shared.txt": "1\n2\n3\n4\nfive\n" });
    const l3 = commit(l2, "layer 3", { "three.txt": "3\n", "a.txt": "a, three\n" });
    const repo = await bare();
    let gitOnto = trunk;
    let replayOnto = trunk;
    for (const [upstream, head] of [
      [base, l1],
      [l1, l2],
      [l2, l3],
    ] as const) {
      const git = rebasedOnto(gitOnto, upstream, head);
      const r = await replay(repo, {
        ...layerOf(replayOnto, upstream, head),
        upstream: upstream === base ? null : upstream,
      });
      if (git === "conflict" || r._tag !== "Clean") throw new Error(`${head}: not clean`);
      expect(shape(repo, r)).toEqual(withoutHead(git));
      gitOnto = git.head;
      replayOnto = r.head;
    }
  });
});

const withoutHead = (g: ReturnType<typeof rebasedOnto>) =>
  g === "conflict" ? g : { tree: g.tree, subjects: g.subjects };
