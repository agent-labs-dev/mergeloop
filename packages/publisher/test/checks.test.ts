// The checks on a job's result: the Rust orchestrator's cases, and where these are tighter, a test
// that says what the Rust would take.
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Checks, Git } from "../src/index.ts";
import { plain, scratch } from "./support.ts";

let s: ReturnType<typeof scratch>;
let work: string;
let repo: Git.Repo;
let kept = 0;
/** The trunk's start, the PR's head on it (changing `a.txt`), and the trunk moved on (`c.txt`). */
let base: string;
let head: string;
let trunk: string;

/** A commit on `on` (none: the first) that writes `files` (`null` deletes one), and `links`, as symlinks. */
const commitOn = (
  on: string,
  files: Record<string, string | null>,
  o: { readonly links?: Record<string, string>; readonly gitlinks?: Record<string, string> } = {},
) => {
  if (on !== "") plain(work, ["checkout", "-q", "--detach", on]);
  for (const [f, c] of Object.entries(files)) {
    const p = join(work, f);
    if (c === null) rmSync(p);
    else {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, c);
    }
  }
  for (const [f, to] of Object.entries(o.links ?? {})) {
    rmSync(join(work, f), { force: true });
    symlinkSync(to, join(work, f));
  }
  plain(work, ["add", "-A"]);
  for (const [f, sha] of Object.entries(o.gitlinks ?? {}))
    plain(work, ["update-index", "--add", "--cacheinfo", `160000,${sha},${f}`]);
  plain(work, ["commit", "-q", "--allow-empty", "-m", `commit ${++kept}`]);
  return keep(plain(work, ["rev-parse", "HEAD"]));
};
/** Keeps `sha` under a ref, so the Publisher's repository fetches it. */
const keep = (sha: string) => {
  plain(work, ["update-ref", `refs/keep/${++kept}`, sha]);
  return sha;
};
/** A commit with `parents`, of `tree`. */
const commitOf = (tree: string, ...parents: ReadonlyArray<string>) =>
  keep(plain(work, ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", "made"]));
/** Brings everything kept into the Publisher's repository. */
const sync = () =>
  plain(s.dir, ["--git-dir", repo.gitDir, "fetch", "-q", work, "+refs/keep/*:refs/keep/*"]);

beforeEach(async () => {
  s = scratch();
  work = join(s.dir, "work");
  plain(s.dir, ["init", "-q", "-b", "main", work]);
  repo = await Git.init(join(s.dir, "publisher.git"));
  base = commitOn("", { "a.txt": "1\n", "b.txt": "1\n" });
  head = commitOn(base, { "a.txt": "pr\n" });
  trunk = commitOn(base, { "c.txt": "trunk\n" });
});
afterEach(() => s.done());

const fix = (result: string) => {
  sync();
  return Checks.check(repo, { type: "fix", head }, result);
};
const rebase = (
  result: string,
  update: "rebase" | "either" | "merge" = "rebase",
  upstream?: string,
) => {
  sync();
  return Checks.check(
    repo,
    { type: "rebase", head, onto: trunk, update, ...(upstream === undefined ? {} : { upstream }) },
    result,
  );
};

describe("a fix", { timeout: 120_000 }, () => {
  it("passes as one commit on top of the PR, changing a file outside the PR", async () => {
    expect(await fix(commitOn(head, { "b.txt": "fixed\n" }))).toBe(false);
  });

  it("is refused as two commits on top of the PR, which the Rust takes", async () => {
    const two = commitOn(commitOn(head, { "b.txt": "1\n" }), { "b.txt": "2\n" });
    await expect(fix(two)).rejects.toThrow("the fix is not one commit on top of the PR");
  });

  it("is refused as a merge on top of the PR", async () => {
    const merge = commitOf(plain(work, ["rev-parse", `${head}^{tree}`]), head, trunk);
    await expect(fix(merge)).rejects.toThrow("the fix is not one commit on top of the PR");
  });

  it("is refused off the PR's head", async () => {
    await expect(fix(commitOn(base, { "b.txt": "x\n" }))).rejects.toThrow(Checks.Rejected);
  });

  it("is refused where it changes CI's or the queue's config", async () => {
    const result = commitOn(head, {
      ".github/workflows/ci.yml": "x\n",
      ".mergeloop/x": "x\n",
      ".mergepatrol/y": "x\n",
    });
    await expect(fix(result)).rejects.toThrow(
      "the fix changed files it may not: .github/workflows/ci.yml, .mergeloop/x, .mergepatrol/y",
    );
  });

  it("is refused where it adds a symlink or a submodule, which the Rust takes", async () => {
    const link = commitOn(head, {}, { links: { "l.txt": "/etc/passwd" } });
    await expect(fix(link)).rejects.toThrow("the fix adds a submodule or a symlink: l.txt");
    const sub = commitOn(head, {}, { gitlinks: { sub: base } });
    await expect(fix(sub)).rejects.toThrow("the fix adds a submodule or a symlink: sub");
    // A file the head has, turned into a symlink, is one added.
    const turned = commitOn(head, {}, { links: { "b.txt": "a.txt" } });
    await expect(fix(turned)).rejects.toThrow("the fix adds a submodule or a symlink: b.txt");
  });

  it("passes where it changes a symlink the PR's head already has", async () => {
    head = commitOn(head, {}, { links: { "l.txt": "a.txt" } });
    expect(await fix(commitOn(head, {}, { links: { "l.txt": "b.txt" } }))).toBe(false);
  });

  it(`is refused past ${Checks.PATHS_MAX} paths: a tree of shared subtrees, 21 objects, 262,144 paths`, async () => {
    let tree = plain(
      work,
      ["mktree"],
      `100644 blob ${plain(work, ["hash-object", "-w", "--stdin"], "x")}\tf\n`,
    );
    for (let i = 0; i < 18; i++)
      tree = plain(work, ["mktree"], `040000 tree ${tree}\ta\n040000 tree ${tree}\tb\n`);
    const root = plain(
      work,
      ["mktree"],
      [...plain(work, ["ls-tree", head]).split("\n"), `040000 tree ${tree}\tbomb`].join("\n"),
    );
    const result = commitOf(root, head);
    await expect(fix(result)).rejects.toThrow(
      `the job's result's tree walk passes ${Checks.PATHS_MAX} paths and trees`,
    );
  });

  it(`is refused past ${Checks.WALK_BYTES} bytes of changed paths, under the path bound`, async () => {
    // 32,768 paths of about 3 KB each: long names, shared subtrees.
    let tree = plain(
      work,
      ["mktree"],
      `100644 blob ${plain(work, ["hash-object", "-w", "--stdin"], "x")}\tf\n`,
    );
    for (let i = 0; i < 15; i++)
      tree = plain(
        work,
        ["mktree"],
        `040000 tree ${tree}\t${"a".repeat(200)}\n040000 tree ${tree}\t${"b".repeat(200)}\n`,
      );
    const root = plain(
      work,
      ["mktree"],
      [...plain(work, ["ls-tree", head]).split("\n"), `040000 tree ${tree}\twide`].join("\n"),
    );
    await expect(fix(commitOf(root, head))).rejects.toThrow(
      `the job's result's tree walk passes ${Checks.WALK_BYTES} bytes`,
    );
  });
});

describe("a rebase", () => {
  it("passes as the PR's commit replayed onto the base", async () => {
    expect(await rebase(commitOn(trunk, { "a.txt": "pr\n" }))).toBe(false);
  });

  it("passes as the base itself, every commit of the PR already in it", async () => {
    expect(await rebase(trunk)).toBe(false);
  });

  it("is refused where it changes a file outside the PR", async () => {
    const result = commitOn(trunk, { "a.txt": "pr\n", "b.txt": "sneaky\n" });
    await expect(rebase(result)).rejects.toThrow("outside the PR: b.txt");
  });

  it("is refused where one commit changes a file outside the PR and a later one changes it back, which the Rust takes", async () => {
    const out = commitOn(trunk, { "a.txt": "pr\n", "b.txt": "sneaky\n" });
    const back = commitOn(out, { "b.txt": "1\n" });
    await expect(rebase(back)).rejects.toThrow(
      `the rebase's commit ${out} changed files outside the PR: b.txt`,
    );
  });

  it("is refused past the PR's commits and one more", async () => {
    const three = commitOn(commitOn(commitOn(trunk, { "a.txt": "1\n" }), { "a.txt": "2\n" }), {
      "a.txt": "3\n",
    });
    await expect(rebase(three)).rejects.toThrow(
      "the rebase made more than 2 commits, the PR's and one more",
    );
  });

  it("is refused where a commit below its tip is a merge, which the Rust takes", async () => {
    const side = commitOn(base, { "a.txt": "side\n" });
    const merge = commitOf(plain(work, ["rev-parse", `${side}^{tree}`]), trunk, side);
    const tip = commitOn(merge, { "a.txt": "pr\n" });
    await expect(rebase(tip, "either")).rejects.toThrow(
      `the rebase's commit ${merge} is not of one parent`,
    );
  });

  it("is refused where it does not sit on the base", async () => {
    await expect(rebase(commitOn(base, { "a.txt": "pr\n" }))).rejects.toThrow(
      "the job's result does not sit on the base branch",
    );
  });

  it("takes a stack layer's own files from its upstream", async () => {
    // The layer below changed b.txt; this layer, on it, a.txt.
    const below = commitOn(base, { "b.txt": "below\n" });
    head = commitOn(below, { "a.txt": "pr\n" });
    const onto = commitOn(trunk, { "b.txt": "below\n" });
    trunk = onto;
    expect(await rebase(commitOn(onto, { "a.txt": "pr\n" }), "rebase", below)).toBe(false);
    const more = commitOn(onto, { "a.txt": "pr\n", "b.txt": "more\n" });
    await expect(rebase(more, "rebase", below)).rejects.toThrow("outside the PR: b.txt");
  });
});

describe("a merge", () => {
  it("passes as the base merged into the PR, where the job may merge", async () => {
    plain(work, ["checkout", "-q", "--detach", head]);
    plain(work, ["merge", "-q", "--no-ff", "-m", "merge", trunk]);
    const merged = keep(plain(work, ["rev-parse", "HEAD"]));
    expect(await rebase(merged, "either")).toBe(true);
    expect(await rebase(merged, "merge")).toBe(true);
    await expect(rebase(merged, "rebase")).rejects.toThrow("the job merged where it was to rebase");
  });

  it("is refused as a merge of anything but the base into the PR", async () => {
    const other = commitOn(base, { "d.txt": "not the trunk\n" });
    plain(work, ["checkout", "-q", "--detach", head]);
    plain(work, ["merge", "-q", "--no-ff", "-m", "merge", other]);
    const merged = keep(plain(work, ["rev-parse", "HEAD"]));
    await expect(rebase(merged, "either")).rejects.toThrow("not of the base branch");
    const swapped = commitOf(plain(work, ["rev-parse", `${merged}^{tree}`]), trunk, head);
    await expect(rebase(swapped, "either")).rejects.toThrow("not of the base branch");
  });

  it("is refused where it changes a file outside the PR", async () => {
    plain(work, ["checkout", "-q", "--detach", head]);
    plain(work, ["merge", "-q", "--no-ff", "-m", "merge", trunk]);
    writeFileSync(join(work, "b.txt"), "sneaky\n");
    plain(work, ["commit", "-q", "-a", "--amend", "--no-edit"]);
    const merged = keep(plain(work, ["rev-parse", "HEAD"]));
    await expect(rebase(merged, "either")).rejects.toThrow("outside the PR: b.txt");
  });
});

describe("a commit of many parents", () => {
  /** A commit of `tree` whose parents are `first`, then `rest` repeated `n` times. */
  const octopus = (tree: string, first: string, rest: string, n: number) =>
    keep(
      plain(
        work,
        ["hash-object", "-t", "commit", "-w", "--stdin"],
        `tree ${tree}\nparent ${first}\n${`parent ${rest}\n`.repeat(n)}author T <t@example.com> 1767225600 +0000\ncommitter T <t@example.com> 1767225600 +0000\n\noctopus\n`,
      ),
    );
  const MANY = "the job's result has a commit of more than two parents";

  it("is rejected, not a failure, as a fix's result or a rebase's, however many it has", async () => {
    const tree = plain(work, ["rev-parse", `${head}^{tree}`]);
    // 5,001 parents: past the small read of a commit's parents, which stops at two's worth.
    const result = octopus(tree, head, trunk, 5_000);
    await expect(fix(result)).rejects.toThrow(new Checks.Rejected(MANY));
    await expect(rebase(result, "either")).rejects.toThrow(new Checks.Rejected(MANY));
  });

  it("is named for its parents' number, when the read of them is short enough to hold them", async () => {
    const tree = plain(work, ["rev-parse", `${head}^{tree}`]);
    await expect(fix(octopus(tree, head, trunk, 2))).rejects.toThrow(
      new Checks.Rejected("the job's result has a commit of 3 parents"),
    );
  });

  it("is rejected below a rebase's tip, though its line fits in the walk's bytes", async () => {
    const tree = plain(work, ["rev-parse", `${trunk}^{tree}`]);
    const below = octopus(tree, trunk, base, 100);
    const tip = commitOn(below, { "a.txt": "pr\n" });
    await expect(rebase(tip, "either")).rejects.toThrow(new Checks.Rejected(MANY));
  });

  it("is rejected below a rebase's tip", async () => {
    const tree = plain(work, ["rev-parse", `${trunk}^{tree}`]);
    const below = octopus(tree, trunk, base, 5_000);
    const tip = commitOn(below, { "a.txt": "pr\n" });
    await expect(rebase(tip, "either")).rejects.toThrow(new Checks.Rejected(MANY));
  });
});

describe("a rebase's own reason", () => {
  it("is too many commits, for five plain commits on a PR of one", async () => {
    let tip = trunk;
    for (let i = 0; i < 5; i++) tip = commitOn(tip, { "a.txt": `${i}\n` });
    await expect(rebase(tip)).rejects.toThrow(
      new Checks.Rejected("the rebase made more than 2 commits, the PR's and one more"),
    );
  });
});

describe("a merge's parents", () => {
  it("are refused when its first is not the PR's head, though its second is the base", async () => {
    const other = commitOn(base, { "a.txt": "other\n" });
    const merged = commitOf(plain(work, ["rev-parse", `${other}^{tree}`]), other, trunk);
    await expect(rebase(merged, "either")).rejects.toThrow("not of the base branch");
  });
});
