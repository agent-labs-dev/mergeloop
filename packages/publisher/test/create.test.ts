// A checked result, created on GitHub: replayed commits each on the one made before, their trees
// GitHub's own and equal to the result's, the App's commits carrying only the message and the
// author as a trailer; a merge as one commit on the head and the base; only the blobs GitHub may
// lack uploaded. As the Rust's `create_commits` and `create_merge`, on synthetic repositories.
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Checks, Create, Git, Remote } from "../src/index.ts";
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
