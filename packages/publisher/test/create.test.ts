// A checked result, created on GitHub: replayed commits each on the one made before, their trees
// GitHub's own and equal to the result's, the App's commits carrying only the message and the
// author as a trailer; a merge as one commit on the head and the base; only the blobs GitHub may
// lack uploaded. As the Rust's `create_commits` and `create_merge`, on synthetic repositories.
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bundle, Checks, Create, Git, Remote, Upload } from "../src/index.ts";
import { fakeGitHub } from "./fakeGitHub.ts";
import { plain, scratch } from "./support.ts";

let s: ReturnType<typeof scratch>;
let gh: ReturnType<typeof fakeGitHub>;
let repo: Git.Repo;
beforeEach(async () => {
  s = scratch();
  gh = fakeGitHub(s.dir);
  repo = await Git.init(join(s.dir, "publisher.git"));
});
afterEach(() => s.done());

/** Plain git on GitHub's repository, building what the PR and the base branch hold there. */
const onGitHub = (args: ReadonlyArray<string>, input?: string | Buffer) =>
  plain(s.dir, ["--git-dir", gh.gitDir, ...args], input);
/** Plain git on the Publisher's, building the job's result. */
const here = (args: ReadonlyArray<string>, input?: string | Buffer) =>
  plain(s.dir, ["--git-dir", repo.gitDir, ...args], input);

const build = (g: typeof here) => ({
  blob: (text: string) => g(["hash-object", "-w", "--stdin"], text),
  tree: (...entries: ReadonlyArray<string>) => g(["mktree"], entries.map((e) => `${e}\n`).join("")),
  commit: (t: string, message: string, ...parents: ReadonlyArray<string>) =>
    g(["commit-tree", t, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], message),
});

/** What the Publisher's repository has of GitHub's: the base branch and the PR, as fetched. */
const fetchFromGitHub = () => here(["fetch", "-q", gh.gitDir, "+refs/heads/*:refs/heads/*"]);

/** The base branch moved, the PR's two commits on the old base: on GitHub, and fetched. */
const history = () => {
  const g = build(onGitHub);
  const A = g.blob("a");
  const gone = g.blob("gone");
  const base = g.commit(g.tree(`100644 blob ${A}\ta`, `100644 blob ${gone}\tgone`), "base");
  const P = g.blob("the PR's p");
  const Q = g.blob("the PR's q");
  const h1 = g.commit(
    g.tree(`100644 blob ${A}\ta`, `100644 blob ${gone}\tgone`, `100644 blob ${P}\tp`),
    "add p",
    base,
  );
  const head = g.commit(
    g.tree(
      `100644 blob ${A}\ta`,
      `100644 blob ${gone}\tgone`,
      `100644 blob ${P}\tp`,
      `100644 blob ${Q}\tq`,
    ),
    "add q\n\nCo-authored-by: Test <test@example.com>",
    h1,
  );
  const A2 = g.blob("a, moved on");
  const onto = g.commit(
    g.tree(`100644 blob ${A2}\ta`, `100644 blob ${gone}\tgone`),
    "trunk moved",
    base,
  );
  onGitHub(["update-ref", "refs/heads/main", onto]);
  onGitHub(["update-ref", "refs/heads/pr", head]);
  fetchFromGitHub();
  return { A2, P, gone, head, onto };
};

const parentsOf = (sha: string) =>
  onGitHub(["rev-list", "--parents", "-n1", sha]).split(" ").slice(1);
const treeOn = (g: typeof here, sha: string) => g(["rev-parse", `${sha}^{tree}`]);

describe("replayed commits", () => {
  it("are made on GitHub one on another, each tree as the result's, the App's with the author as a trailer, as the Rust", async () => {
    const { A2, P, gone, head, onto } = history();
    const g = build(here);
    const Q2 = g.blob("q, resolved");
    const sub = g.commit(g.tree(), "a submodule's commit");
    const r1 = g.commit(
      g.tree(`100644 blob ${A2}\ta`, `100644 blob ${gone}\tgone`, `100644 blob ${P}\tp`),
      "add p",
      onto,
    );
    const result = g.commit(
      g.tree(
        `100644 blob ${A2}\ta`,
        `100644 blob ${P}\tp`,
        `100644 blob ${Q2}\tq`,
        `160000 commit ${sub}\tsub`,
      ),
      "add q\n\nCo-authored-by: Test <test@example.com>",
      r1,
    );
    const made = await Create.commits(repo, Remote.remote("o/r", gh.send), {
      base: onto,
      head,
      result,
    });
    // Only the resolution is new to GitHub: `p` is the PR's own, `a` the base branch's.
    expect(gh.made.blobs).toEqual([Q2]);
    const [x2parent] = parentsOf(made);
    expect(parentsOf(x2parent as string)).toEqual([onto]);
    expect(treeOn(onGitHub, made)).toBe(treeOn(here, result));
    expect(treeOn(onGitHub, x2parent as string)).toBe(treeOn(here, r1));
    expect(gh.made.commits.map((c) => c.message)).toEqual([
      "add p\n\nCo-authored-by: Test <test@example.com>\n",
      // The trailer it already had, not added twice.
      "add q\n\nCo-authored-by: Test <test@example.com>\n",
    ]);
    // The deleted path and the submodule, as the Rust's `tree_entry` makes them.
    expect(gh.made.trees[1]?.tree).toEqual(
      expect.arrayContaining([
        { path: "gone", mode: "100644", type: "blob", sha: null },
        { path: "sub", mode: "160000", type: "commit", sha: sub },
      ]),
    );
    expect(onGitHub(["log", "-1", "--format=%an", made])).toBe("mergeloop[bot]");
  });

  it("carry a message that begins with a byte-order mark with it", async () => {
    const { A2, P, gone, head, onto } = history();
    const g = build(here);
    const result = g.commit(
      g.tree(`100644 blob ${A2}\ta`, `100644 blob ${gone}\tgone`, `100644 blob ${P}\tp`),
      "\uFEFFadd p",
      onto,
    );
    await Create.commits(repo, Remote.remote("o/r", gh.send), { base: onto, head, result });
    expect(gh.made.commits.map((c) => c.message)).toEqual([
      "\uFEFFadd p\n\nCo-authored-by: Test <test@example.com>\n",
    ]);
  });

  it("are refused when none is left after the rebase, as the Rust", async () => {
    const { head, onto } = history();
    await expect(
      Create.commits(repo, Remote.remote("o/r", gh.send), { base: onto, head, result: onto }),
    ).rejects.toThrow(new Checks.Rejected("the PR has no changes left after the rebase"));
    expect(gh.made.commits).toEqual([]);
  });

  it("stop at a tree GitHub makes under another id, making no commit of it", async () => {
    const { A2, head, onto } = history();
    const g = build(here);
    const result = g.commit(g.tree(`100644 blob ${A2}\ta`), "drop gone", onto);
    // GitHub's answers, with every tree's id another.
    const wrong = (async (url: string, init: RequestInit) => {
      const res = await gh.send(url, init);
      if (!url.endsWith("/git/trees")) return res;
      const json = (await res.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...json, sha: "f".repeat(40) }), { status: 201 });
    }) as unknown as typeof fetch;
    await expect(
      Create.commits(repo, Remote.remote("o/r", wrong), { base: onto, head, result }),
    ).rejects.toThrow(Create.Mismatch);
    expect(gh.made.commits).toEqual([]);
  });

  it("refuse a message that is not UTF-8", async () => {
    const { A2, head, onto } = history();
    const g = build(here);
    const t = g.tree(`100644 blob ${A2}\ta`);
    const header = `tree ${t}\nparent ${onto}\nauthor T <t@e> 0 +0000\ncommitter T <t@e> 0 +0000\n\n`;
    const raw = here(
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      Buffer.concat([Buffer.from(header), Buffer.from([0xff, 0xfe, 0x0a])]),
    );
    await expect(
      Create.commits(repo, Remote.remote("o/r", gh.send), { base: onto, head, result: raw }),
    ).rejects.toThrow(Checks.Rejected);
  });
});

describe("a merge", () => {
  it("is one commit on the head and the base, its tree the result's, its message the merge's, uploading only what it made, as the Rust", async () => {
    const { A2, P, gone, head, onto } = history();
    const g = build(here);
    const Qm = g.blob("q, as the merge made it");
    const result = g.commit(
      g.tree(
        `100644 blob ${A2}\ta`,
        `100644 blob ${gone}\tgone`,
        `100644 blob ${P}\tp`,
        `100644 blob ${Qm}\tq`,
      ),
      "Merge main into pr",
      head,
      onto,
    );
    const made = await Create.merge(repo, Remote.remote("o/r", gh.send), { head, onto, result });
    expect(gh.made.blobs).toEqual([Qm]);
    expect(parentsOf(made)).toEqual([head, onto]);
    expect(treeOn(onGitHub, made)).toBe(treeOn(here, result));
    expect(gh.made.commits.map((c) => c.message)).toEqual(["Merge main into pr"]);
  });
});

/** GitHub's answers, but a tree of more entries than `most` times out, as GitHub answers one. */
const timingOut = (most: number) => {
  const sizes: Array<number> = [];
  const send = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/git/trees")) {
      const n = (JSON.parse(String(init.body)) as { tree: Array<unknown> }).tree.length;
      sizes.push(n);
      if (n > most)
        return new Response(JSON.stringify({ message: "The request timed out." }), { status: 422 });
    }
    return gh.send(url, init);
  }) as unknown as typeof fetch;
  return { send, sizes };
};

describe("an empty commit or merge", () => {
  it("is made on its parent's tree, with no tree asked for, as the Rust", async () => {
    const { A2, gone, head, onto } = history();
    const g = build(here);
    const same = g.tree(`100644 blob ${A2}\ta`, `100644 blob ${gone}\tgone`);
    const empty = g.commit(same, "nothing", onto);
    const made = await Create.commits(repo, Remote.remote("o/r", gh.send), {
      base: onto,
      head,
      result: empty,
    });
    expect(gh.made.trees).toEqual([]);
    expect(treeOn(onGitHub, made)).toBe(treeOn(here, onto));
    const merge = g.commit(treeOn(here, head), "Merge main", head, onto);
    const merged = await Create.merge(repo, Remote.remote("o/r", gh.send), {
      head,
      onto,
      result: merge,
    });
    expect(gh.made.trees).toEqual([]);
    expect(parentsOf(merged)).toEqual([head, onto]);
  });
});

describe("a large tree", () => {
  it("is made in halves, each on the one before, when GitHub times out on it, as the Rust", async () => {
    const { head, onto } = history();
    const g = build(here);
    const files = Array.from({ length: 5 }, (_, i) => `100644 blob ${g.blob(`f${i}`)}\tf${i}`);
    const result = g.commit(g.tree(`100644 blob ${g.blob("a2")}\ta`, ...files), "many", onto);
    const t = timingOut(2);
    await Create.commits(repo, Remote.remote("o/r", t.send), { base: onto, head, result });
    // Every change sent once in a tree GitHub took, none of more than 2: halves of halves.
    expect(t.sizes.filter((n) => n <= 2).reduce((a, b) => a + b, 0)).toBe(7);
    expect(t.sizes[0]).toBe(7);
    const last = gh.made.commits.at(-1);
    expect(last?.tree).toBe(treeOn(here, result));
  });
});

describe("what can refuse the result", () => {
  it("is checked before the first request: a later commit's message that is not UTF-8", async () => {
    const { A2, P, gone, head, onto } = history();
    const g = build(here);
    const r1 = g.commit(
      g.tree(
        `100644 blob ${A2}\ta`,
        `100644 blob ${gone}\tgone`,
        `100644 blob ${P}\tp`,
        `100644 blob ${g.blob("new")}\tn`,
      ),
      "ok",
      onto,
    );
    const t = g.tree(`100644 blob ${A2}\ta`, `100644 blob ${g.blob("newer")}\tn`);
    const header = `tree ${t}\nparent ${r1}\nauthor T <t@e> 0 +0000\ncommitter T <t@e> 0 +0000\n\n`;
    const bad = here(
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      Buffer.concat([Buffer.from(header), Buffer.from([0xff, 0x0a])]),
    );
    await expect(
      Create.commits(repo, Remote.remote("o/r", gh.send), { base: onto, head, result: bad }),
    ).rejects.toThrow(`the commit ${bad} has a message that is not UTF-8`);
    expect(gh.made).toEqual({ blobs: [], trees: [], commits: [] });
  });

  it("is checked before the first request: an author that is not UTF-8, or past its bound", async () => {
    const { A2, head, onto } = history();
    const g = build(here);
    const t = g.tree(`100644 blob ${A2}\ta`, `100644 blob ${g.blob("n")}\tn`);
    for (const [name, why] of [
      [Buffer.from([0x41, 0xff]), "an author that is not UTF-8"],
      [Buffer.from("x".repeat(Create.AUTHOR_MAX)), `an author past ${Create.AUTHOR_MAX} bytes`],
    ] as const) {
      const header = Buffer.concat([
        Buffer.from(`tree ${t}\nparent ${onto}\nauthor `),
        name,
        Buffer.from(` <t@e> 0 +0000\ncommitter T <t@e> 0 +0000\n\nm\n`),
      ]);
      const bad = here(["hash-object", "-t", "commit", "-w", "--stdin", "--literally"], header);
      await expect(
        Create.commits(repo, Remote.remote("o/r", gh.send), { base: onto, head, result: bad }),
      ).rejects.toThrow(why);
    }
    expect(gh.made).toEqual({ blobs: [], trees: [], commits: [] });
  });

  it("is checked before the first request: a message that its trailer takes past the bound", async () => {
    const { A2, head, onto } = history();
    const g = build(here);
    const t = g.tree(`100644 blob ${A2}\ta`, `100644 blob ${g.blob("n")}\tn`);
    const result = g.commit(t, "m".repeat(Remote.MESSAGE_MAX), onto);
    await expect(
      Create.commits(repo, Remote.remote("o/r", gh.send), { base: onto, head, result }),
    ).rejects.toThrow("once its author is added");
    expect(gh.made).toEqual({ blobs: [], trees: [], commits: [] });
  });

  it("takes a merge's message of exactly the bound, which has no trailer to add", async () => {
    const { A2, P, gone, head, onto } = history();
    const g = build(here);
    const result = g.commit(
      g.tree(`100644 blob ${A2}\ta`, `100644 blob ${gone}\tgone`, `100644 blob ${P}\tp`),
      "m".repeat(Remote.MESSAGE_MAX),
      head,
      onto,
    );
    await Create.merge(repo, Remote.remote("o/r", gh.send), { head, onto, result });
    expect(gh.made.commits[0]?.message).toHaveLength(Remote.MESSAGE_MAX);
    const over = g.commit(
      g.tree(`100644 blob ${A2}\ta`, `100644 blob ${gone}\tgone`, `100644 blob ${P}\tp`),
      "m".repeat(Remote.MESSAGE_MAX + 1),
      head,
      onto,
    );
    await expect(
      Create.merge(repo, Remote.remote("o/r", gh.send), { head, onto, result: over }),
    ).rejects.toThrow(`a message past ${Remote.MESSAGE_MAX} bytes`);
  });

  it("holds a replay to its bound of commits", async () => {
    const { A2, head, onto } = history();
    const g = build(here);
    const c1 = g.commit(g.tree(`100644 blob ${A2}\ta`, `100644 blob ${g.blob("1")}\tn`), "1", onto);
    const c2 = g.commit(g.tree(`100644 blob ${A2}\ta`, `100644 blob ${g.blob("2")}\tn`), "2", c1);
    await expect(
      Create.commits(repo, Remote.remote("o/r", gh.send), { base: onto, head, result: c2 }, 1),
    ).rejects.toThrow("more than 1 commits to create");
    expect(Create.COMMITS_MAX).toBe(10_000);
  });
});

describe("a merge's own", () => {
  it("stops at a tree GitHub makes under another id, and uploads no submodule's commit", async () => {
    const { A2, P, gone, head, onto } = history();
    const g = build(here);
    const sub = g.commit(g.tree(), "a submodule");
    const result = g.commit(
      g.tree(
        `100644 blob ${A2}\ta`,
        `100644 blob ${gone}\tgone`,
        `100644 blob ${P}\tp`,
        `160000 commit ${sub}\tsub`,
      ),
      "Merge main",
      head,
      onto,
    );
    const wrong = (async (url: string, init: RequestInit) => {
      const res = await gh.send(url, init);
      if (!url.endsWith("/git/trees")) return res;
      const json = (await res.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...json, sha: "f".repeat(40) }), { status: 201 });
    }) as unknown as typeof fetch;
    await expect(
      Create.merge(repo, Remote.remote("o/r", wrong), { head, onto, result }),
    ).rejects.toThrow(Create.Mismatch);
    expect(gh.made.blobs).toEqual([]);
    expect(gh.made.commits).toEqual([]);
  });

  it("lists what the merge made within its bound", async () => {
    const { A2, P, gone, head, onto } = history();
    const g = build(here);
    const result = g.commit(
      g.tree(
        `100644 blob ${A2}\ta`,
        `100644 blob ${gone}\tgone`,
        `100644 blob ${P}\tp`,
        `100644 blob ${g.blob("m")}\tm`,
      ),
      "Merge",
      head,
      onto,
    );
    // The merge commit, its tree and the one blob: three objects.
    await expect(Upload.made(repo, [P], result, [head, onto], 2)).rejects.toThrow(
      new Bundle.Refused("more than 2 objects in the merge"),
    );
    expect(await Upload.made(repo, [P], result, [head, onto], 3)).toEqual([]);
  });
});
