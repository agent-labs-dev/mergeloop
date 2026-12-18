// The preparing phase's replay, against real repositories built here, each case held to what the
// Rust's job does with the same history: `git rebase -q <onto>` in a worktree (`Git::rebase`), run
// here on a copy of the history, with hooks off as the Rust runs it. Where the replay is not sure,
// it says conflict; it never says clean where the rebase conflicts.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as Git from "../src/git.ts";
import { Moved, prepared } from "../src/prepare.ts";
import { type Replay, replay } from "../src/replay.ts";
import { plain, scratch } from "./support.ts";

/** A worktree to build history in, and the Publisher's bare repository holding all of it. */
const world = () => {
  const s = scratch();
  const w = join(s.dir, "w");
  mkdirSync(w);
  plain(w, ["init", "-q", "-b", "main"]);
  /** Files written (`null` removes one), then committed. */
  const commit = (message: string, files: Record<string, string | null> = {}) => {
    for (const [path, text] of Object.entries(files)) {
      if (text === null) rmSync(join(w, path));
      else {
        mkdirSync(join(w, path, ".."), { recursive: true });
        writeFileSync(join(w, path), text);
      }
    }
    plain(w, ["add", "-A"]);
    plain(w, ["commit", "-q", "--allow-empty", "-m", message]);
    return plain(w, ["rev-parse", "HEAD"]);
  };
  const bare = async () => {
    const repo = await Git.init(join(s.dir, `bare-${Math.random().toString(36).slice(2)}.git`));
    plain(s.dir, ["--git-dir", repo.gitDir, "fetch", "-q", w, "+refs/heads/*:refs/heads/*"]);
    return repo;
  };
  return { s, w, commit, bare };
};
type World = ReturnType<typeof world>;

/** What the Rust's job gets: `git rebase -q onto` from `head`; its tree and subjects, or a conflict. */
const rebased = (w: string, onto: string, head: string) => {
  plain(w, ["checkout", "-q", "--detach", head]);
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "rebase", "-q", onto], {
    cwd: w,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_COMMITTER_NAME: "R",
      GIT_COMMITTER_EMAIL: "r@example.com",
    },
  });
  if (r.status !== 0) {
    plain(w, ["rebase", "--abort"]);
    return "conflict" as const;
  }
  return shape(w, onto, plain(w, ["rev-parse", "HEAD"]));
};
const shape = (dir: string, onto: string, head: string) => ({
  tree: plain(dir, ["rev-parse", `${head}^{tree}`]),
  messages: plain(dir, ["log", "--reverse", "--format=%s", `${onto}..${head}`]),
});

/** A trunk and a PR from one base: `trunk` and `pr` each a list of commits' files. */
const history = (
  trunk: ReadonlyArray<Record<string, string | null>>,
  pr: ReadonlyArray<Record<string, string | null>>,
  first: Record<string, string> = {},
) => {
  const w = world();
  const base = w.commit("base", {
    "shared.txt": "a\nb\nc\n",
    "keep.txt": "k\n",
    "f.dat": "1\n2\n3\n4\n5\n",
    ...first,
  });
  let onto = base;
  trunk.forEach((f, i) => {
    onto = w.commit(`trunk ${i}`, f);
  });
  plain(w.w, ["checkout", "-q", "-b", "pr", base]);
  let head = base;
  pr.forEach((f, i) => {
    head = w.commit(`pr ${i}`, f);
  });
  plain(w.w, ["checkout", "-q", "main"]);
  return { w, base, onto, head };
};

const rebase = (onto: string, head: string): Replay => ({
  head,
  onto,
  upstream: null,
  update: "rebase",
});

/** The replay of `onto..head` and the Rust's rebase of it, both. */
const both = async (w: World, onto: string, head: string, more: Partial<Replay> = {}) => {
  const repo = await w.bare();
  const r = await replay(repo, { ...rebase(onto, head), ...more });
  const at = (args: ReadonlyArray<string>) => plain(w.s.dir, ["--git-dir", repo.gitDir, ...args]);
  const got =
    r._tag === "Clean"
      ? {
          tree: at(["rev-parse", `${r.head}^{tree}`]),
          messages: at(["log", "--reverse", "--format=%s", `${onto}..${r.head}`]),
        }
      : "conflict";
  return { r, got, rust: rebased(w.w, onto, head), repo };
};

const inWorld = async <A>(w: World, f: () => Promise<A>) => {
  try {
    return await f();
  } finally {
    w.s.done();
  }
};

describe("a rebase's replay, against the Rust's rebase", () => {
  it("is clean as the rebase is: the same tree and commits", async () => {
    const { w, onto, head } = history(
      [{ "t.txt": "trunk\n" }],
      [{ "p.txt": "one\n" }, { "q.txt": "two\n" }],
    );
    await inWorld(w, async () => {
      const { r, got, rust } = await both(w, onto, head);
      expect(r).toMatchObject({ _tag: "Clean", replayed: 2 });
      expect(got).toEqual(rust);
    });
  });

  it("is a conflict where the rebase conflicts", async () => {
    const { w, onto, head } = history(
      [{ "shared.txt": "a\nfrom main\nc\n" }],
      [{ "shared.txt": "a\nfrom the pr\nc\n" }],
    );
    await inWorld(w, async () => {
      const { r, rust } = await both(w, onto, head);
      expect([r._tag, rust]).toEqual(["Conflict", "conflict"]);
    });
  });

  it("leaves a PR already on its trunk as it is", async () => {
    const { w, base, head } = history([], [{ "p.txt": "one\n" }]);
    await inWorld(w, async () => {
      const { r, rust } = await both(w, base, head);
      expect(r).toEqual({ _tag: "Clean", head, replayed: 0 });
      expect(rust).toEqual(shape(w.w, base, head));
    });
  });

  it("drops the trunk's patches and commits that become empty, keeps commits empty to begin with", async () => {
    const cases: ReadonlyArray<
      [
        string,
        ReadonlyArray<Record<string, string | null>>,
        ReadonlyArray<Record<string, string | null>>,
        number,
      ]
    > = [
      [
        "a commit the trunk has, one that becomes empty",
        [{ "p.txt": "one\n" }, { "keep.txt": "k\nmore\n", "g.txt": "g\n" }],
        [{ "p.txt": "one\n" }, { "keep.txt": "k\nmore\n" }, { "own.txt": "mine\n" }],
        1,
      ],
      [
        "a commit the trunk took and changed since",
        [{ "shared.txt": "a\nB\nc\n" }, { "shared.txt": "a\nB2\nc\n" }],
        [{ "shared.txt": "a\nB\nc\n" }, { "own.txt": "mine\n" }],
        1,
      ],
      ["a commit empty to begin with", [{ "t.txt": "t\n" }], [{ "p.txt": "p\n" }, {}], 2],
      // A recheck leaves an empty commit on the trunk: the PR's empty one is kept all the same.
      ["an empty commit on both sides", [{}], [{ "p.txt": "p\n" }, {}], 2],
    ];
    for (const [what, trunk, pr, n] of cases) {
      const { w, onto, head } = history(trunk, pr);
      await inWorld(w, async () => {
        const { r, got, rust } = await both(w, onto, head);
        expect(r, what).toMatchObject({ _tag: "Clean", replayed: n });
        expect(got, what).toEqual(rust);
      });
    }
  });

  it("merges by the trunk's attributes, and refuses a PR that changes any", async () => {
    // The trunk's own: a file it marks binary, changed at both ends.
    const lines = (first: string, last: string) => `${first}\n2\n3\n4\n${last}\n`;
    const trunk = history(
      [{ ".gitattributes": "*.dat merge=binary\n", "f.dat": lines("one", "5") }],
      [{ "f.dat": lines("1", "five") }],
    );
    await inWorld(trunk.w, async () => {
      const { r, rust } = await both(trunk.w, trunk.onto, trunk.head);
      expect([r._tag, rust]).toEqual(["Conflict", "conflict"]);
    });
    // The PR's: added, removed, in a subdirectory, added then removed. Each the rebase reads after
    // each commit, so each is refused.
    const cases: ReadonlyArray<
      [string, ReadonlyArray<Record<string, string | null>>, Record<string, string>]
    > = [
      [
        "added",
        [{ ".gitattributes": "*.dat merge=binary\n" }, { "f.dat": lines("1", "FIVE") }],
        {},
      ],
      [
        "removed",
        [{ ".gitattributes": null }, { "shared.txt": "a\nPR\nc\n" }],
        { ".gitattributes": "*.txt merge=union\n" },
      ],
      [
        "in a subdirectory",
        [
          { "sub/.gitattributes": "*.dat merge=binary\n", "sub/f.dat": "1\n2\n" },
          { "sub/f.dat": "1\nX\n" },
        ],
        {},
      ],
      [
        "added then removed",
        [{ ".gitattributes": "*.txt filter=lfs\n", "p.txt": "p\n" }, { ".gitattributes": null }],
        {},
      ],
    ];
    for (const [what, pr, first] of cases) {
      const { w, onto, head } = history(
        [{ "f.dat": lines("ONE", "5"), "shared.txt": "a\nTRUNK\nc\n" }],
        pr,
        first,
      );
      await inWorld(w, async () => {
        const repo = await w.bare();
        expect(await replay(repo, rebase(onto, head)), what).toMatchObject({
          _tag: "Conflict",
          why: expect.stringContaining(".gitattributes"),
        });
      });
    }
  });

  it("refuses a PR commit that changes a .gitattributes as the trunk did, which no step shows", async () => {
    const { w, onto, head } = history(
      [{ ".gitattributes": "*.dat merge=binary\n" }],
      [{ ".gitattributes": "*.dat merge=binary\n", "p.txt": "p\n" }],
    );
    await inWorld(w, async () => {
      expect(await replay(await w.bare(), rebase(onto, head))).toMatchObject({
        _tag: "Conflict",
        why: "the PR changes .gitattributes",
      });
    });
  });

  it("refuses a filter or a driver not git's own on any path a step touches, its name as git stores it", async () => {
    const cases: ReadonlyArray<
      [
        string,
        Record<string, string>,
        ReadonlyArray<Record<string, string | null>>,
        ReadonlyArray<Record<string, string | null>>,
      ]
    > = [
      [
        "a non-ASCII name",
        { ".gitattributes": "*.txt filter=lfs\n" },
        [{ "t.md": "t\n" }],
        [{ "café.txt": "hello\n" }],
      ],
      [
        "a name with a quote",
        { ".gitattributes": "*.txt merge=ours-custom\n" },
        [{ "t.md": "t\n" }],
        [{ 'a"b.txt': "q\n" }],
      ],
      [
        "a filtered path edited then put back",
        { ".gitattributes": "secret.bin filter=lfs\n", "secret.bin": "s\n" },
        [{ "t.md": "t\n" }],
        [{ "secret.bin": "S\n" }, { "secret.bin": "s\n", "p.md": "p\n" }],
      ],
      [
        "a path the trunk renamed onto a filtered name",
        { ".gitattributes": "*.bin filter=lfs\n", "old.txt": "1\n2\n3\n4\n5\n6\n" },
        [{ "old.txt": null, "new.bin": "1\n2\n3\n4\n5\n6\n" }],
        [{ "old.txt": "1\n2\n3\n4\n5\nsix\n" }],
      ],
      [
        "a path the trunk renamed onto a driven name",
        { ".gitattributes": "*.custom merge=ours-custom\n", "old.txt": "1\n2\n3\n4\n5\n6\n" },
        [{ "old.txt": null, "new.custom": "1\n2\n3\n4\n5\n6\n" }],
        [{ "old.txt": "1\n2\n3\n4\n5\nsix\n" }],
      ],
    ];
    for (const [what, first, trunk, pr] of cases) {
      const { w, onto, head } = history(trunk, pr, first);
      await inWorld(w, async () => {
        const repo = await w.bare();
        expect(await replay(repo, rebase(onto, head)), what).toMatchObject({
          _tag: "Conflict",
          why: expect.stringMatching(/has a filter|names the merge driver/),
        });
      });
    }
    // A bare `merge` is git's own text merge: no driver, and replayed.
    const bare = history([{ "t.md": "t\n" }], [{ "p.txt": "p\n" }], {
      ".gitattributes": "*.txt merge\n",
    });
    await inWorld(bare.w, async () => {
      const { r, got, rust } = await both(bare.w, bare.onto, bare.head);
      expect(r._tag).toBe("Clean");
      expect(got).toEqual(rust);
    });
  });

  it("refuses a submodule on either side of any step, one put back included", async () => {
    const w = world();
    await inWorld(w, async () => {
      const gitlink = (sha: string) =>
        plain(w.w, ["update-index", "--add", "--cacheinfo", `160000,${sha},sub`]);
      const base = w.commit("base", { "a.txt": "a\n" });
      gitlink("1".repeat(40));
      plain(w.w, ["commit", "-q", "-m", "sub at one"]);
      const start = plain(w.w, ["rev-parse", "HEAD"]);
      gitlink("2".repeat(40));
      plain(w.w, ["commit", "-q", "-m", "trunk bumps sub"]);
      const onto = plain(w.w, ["rev-parse", "HEAD"]);
      plain(w.w, ["checkout", "-q", "-b", "pr", start]);
      gitlink("2".repeat(40));
      plain(w.w, ["commit", "-q", "-m", "pr bumps sub"]);
      gitlink("1".repeat(40));
      plain(w.w, ["commit", "-q", "-m", "pr puts sub back"]);
      const head = plain(w.w, ["rev-parse", "HEAD"]);
      void base;
      const repo = await w.bare();
      expect(await replay(repo, rebase(onto, head))).toMatchObject({
        _tag: "Conflict",
        why: expect.stringContaining("submodule"),
      });
    });
  });

  it("sends whatever else it cannot be sure of to the JobBox", async () => {
    const cases: ReadonlyArray<[string, Partial<Replay>]> = [
      ["a stack layer", { upstream: "c".repeat(40) }],
      ["an update that merges", { update: "merge" }],
      ["not an object id", { head: "-n" }],
    ];
    for (const [what, more] of cases) {
      const { w, onto, head } = history([{ "t.txt": "t\n" }], [{ "p.txt": "p\n" }]);
      await inWorld(w, async () => {
        const repo = await w.bare();
        expect(await replay(repo, { ...rebase(onto, head), ...more }), what).toMatchObject({
          _tag: "Conflict",
        });
      });
    }
    // An update that may merge: replayed when the branch holds no merge, refused when it does.
    const { w, onto, head } = history([{ "t.txt": "t\n" }], [{ "p.txt": "p\n" }]);
    await inWorld(w, async () => {
      const repo = await w.bare();
      expect(await replay(repo, { ...rebase(onto, head), update: "either" })).toMatchObject({
        _tag: "Clean",
      });
    });
  });

  it("sends a merge commit in the PR to the JobBox, where the rebase would flatten it", async () => {
    const w = world();
    await inWorld(w, async () => {
      const base = w.commit("base", { "a.txt": "a\n" });
      const onto = w.commit("trunk", { "t.txt": "t\n" });
      plain(w.w, ["checkout", "-q", "-b", "side", base]);
      w.commit("side", { "s.txt": "s\n" });
      plain(w.w, ["checkout", "-q", "-b", "pr", base]);
      w.commit("pr", { "p.txt": "p\n" });
      plain(w.w, ["merge", "-q", "--no-edit", "side"]);
      const head = plain(w.w, ["rev-parse", "HEAD"]);
      for (const update of ["rebase", "either"] as const) {
        const repo = await w.bare();
        expect(await replay(repo, { ...rebase(onto, head), update }), update).toMatchObject({
          _tag: "Conflict",
        });
      }
      // On purpose unlike the Rust: its rebase drops the merge and replays the rest, clean.
      expect(rebased(w.w, onto, head)).not.toBe("conflict");
    });
  });

  it("ends a PR with nothing left once rebased as the Rust does, never as clean", async () => {
    const cases: ReadonlyArray<
      [
        string,
        ReadonlyArray<Record<string, string | null>>,
        ReadonlyArray<Record<string, string | null>>,
      ]
    > = [
      ["no commit beyond the trunk", [{ "t.txt": "t\n" }], []],
      ["every commit become empty", [{ "p.txt": "p\n", "t.txt": "t\n" }], [{ "p.txt": "p\n" }]],
    ];
    for (const [what, trunk, pr] of cases) {
      const { w, onto, head } = history(trunk, pr);
      await inWorld(w, async () => {
        const repo = await w.bare();
        expect(await replay(repo, rebase(onto, head)), what).toEqual({
          _tag: "Conflict",
          why: "the PR has no changes left after the rebase",
        });
      });
    }
  });
});

describe("what the replay carries for creation", () => {
  /** A commit written whole, as its bytes say, on `parent`. */
  const raw = (w: World, parent: string, tree: string, author: Buffer, message: Buffer) => {
    const body = Buffer.concat([
      Buffer.from(`tree ${tree}\nparent ${parent}\nauthor `),
      author,
      Buffer.from(" 1700000000 -0000\ncommitter C <c@example.com> 1700000000 +0000\n\n"),
      message,
    ]);
    const r = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
      cwd: w.w,
      input: body,
    });
    return r.stdout.toString().trim();
  };

  it("keeps each message byte for byte, its body too, and refuses an author not in UTF-8", async () => {
    const w = world();
    await inWorld(w, async () => {
      const base = w.commit("base", { "a.txt": "a\n" });
      const onto = w.commit("trunk", { "t.txt": "t\n" });
      plain(w.w, ["checkout", "-q", "-b", "pr", base]);
      w.commit("tree", { "p.txt": "p\n" });
      const tree = plain(w.w, ["rev-parse", "HEAD^{tree}"]);
      const messages = [
        "one line\n",
        "subject\n\nbody line 1.\nbody line 2.\n",
        "no trailing newline",
      ];
      // Each kind of message, alone, byte for byte.
      for (const m of messages) {
        const one = raw(w, base, tree, Buffer.from("Jürgen <j@example.com>"), Buffer.from(m));
        plain(w.w, ["update-ref", "refs/heads/pr", one]);
        const repo1 = await w.bare();
        const r1 = await replay(repo1, rebase(onto, one));
        const body = spawnSync("git", [
          "--git-dir",
          repo1.gitDir,
          "cat-file",
          "commit",
          (r1 as { head: string }).head,
        ]).stdout;
        expect(body.subarray(body.indexOf("\n\n") + 2).toString("utf8"), JSON.stringify(m)).toBe(m);
        expect(
          plain(w.s.dir, [
            "--git-dir",
            repo1.gitDir,
            "log",
            "-1",
            "--format=%an <%ae>",
            (r1 as { head: string }).head,
          ]),
        ).toBe("Jürgen <j@example.com>");
      }
      // A Latin-1 author: it could not be carried as it is.
      const latin = raw(
        w,
        base,
        tree,
        Buffer.from([
          0x4a, 0xfc, 0x72, 0x67, 0x65, 0x6e, 0x20, 0x3c, 0x6a, 0x40, 0x65, 0x2e, 0x63, 0x3e,
        ]),
        Buffer.from("m\n"),
      );
      plain(w.w, ["update-ref", "refs/heads/pr", latin]);
      expect(await replay(await w.bare(), rebase(onto, latin))).toMatchObject({
        _tag: "Conflict",
        why: expect.stringContaining("UTF-8"),
      });
    });
  });
});

describe("the replay's bounds", () => {
  it("refuses more commits than its cap before its first step, and a replay past its time", async () => {
    const { w, onto, head } = history(
      [{ "t.txt": "t\n" }],
      [{ "p.txt": "p\n" }, { "q.txt": "q\n" }, { "r.txt": "r\n" }],
    );
    await inWorld(w, async () => {
      const repo = await w.bare();
      expect(await replay(repo, rebase(onto, head), { commits: 2, ms: 60_000 })).toEqual({
        _tag: "Conflict",
        why: "more than 2 commits",
      });
      expect(await replay(repo, rebase(onto, head), { commits: 10, ms: 0 })).toMatchObject({
        _tag: "Conflict",
      });
    });
  });

  it("refuses a tree that makes more paths than a walk takes, as a conflict, at the walk's bound", async () => {
    const w = world();
    await inWorld(w, async () => {
      const base = w.commit("base", { "a.txt": "a\n" });
      const onto = w.commit("trunk", { "t.txt": "t\n" });
      // Sixteen levels of two shared subtrees: 65,536 directories and more paths, in 17 trees.
      let tree = plain(
        w.w,
        ["mktree"],
        `100644 blob ${plain(w.w, ["hash-object", "-w", "--stdin"], "x\n")}\tf\n`,
      );
      for (let i = 0; i < 17; i++)
        tree = plain(w.w, ["mktree"], `040000 tree ${tree}\ta\n040000 tree ${tree}\tb\n`);
      const bomb = plain(w.w, ["commit-tree", tree, "-p", base, "-m", "bomb"]);
      plain(w.w, ["update-ref", "refs/heads/pr", bomb]);
      const repo = await w.bare();
      const started = performance.now();
      expect(await replay(repo, rebase(onto, bomb))).toMatchObject({
        _tag: "Conflict",
        why: expect.stringContaining("walk"),
      });
      expect(performance.now() - started).toBeLessThan(20_000);
    });
  }, 30_000);
});

describe("its fetch", () => {
  const specOf = (head: string, onto: string) => ({
    phase: "preparing" as const,
    repo: "o/r",
    pr: 5,
    head,
    onto,
    upstream: null,
    update: "rebase" as const,
    refs: { head: "refs/heads/pr", onto: "refs/heads/main", upstream: null },
  });

  it("says fetched once both refs are at the spec's commits, and replays only after", async () => {
    const { w, onto, head } = history([{ "t.txt": "t\n" }], [{ "p.txt": "p\n" }]);
    await inWorld(w, async () => {
      const order: Array<string> = [];
      const fetch = async (repo: Git.Repo) => {
        plain(w.s.dir, [
          "--git-dir",
          repo.gitDir,
          "fetch",
          "-q",
          w.w,
          "+refs/heads/*:refs/heads/*",
        ]);
        order.push("fetch");
      };
      const work = join(w.s.dir, "work");
      mkdirSync(work);
      expect(
        await prepared(
          { work, fetch, fetched: async () => void order.push("fetched") },
          specOf(head, onto),
        ),
      ).toMatchObject({ _tag: "Clean" });
      expect(order).toEqual(["fetch", "fetched"]);
      // What was fetched taken away as it says fetched: the replay, after it, finds nothing.
      const after = join(w.s.dir, "after");
      mkdirSync(after);
      const away = async () => renameSync(join(after, "repo.git", "objects"), join(after, "gone"));
      expect(
        await prepared({ work: after, fetch, fetched: away }, specOf(head, onto)),
      ).toMatchObject({ _tag: "Conflict" });
    });
  });

  it("refuses a trunk or a head fetched at another commit than the spec's, before fetched", async () => {
    const { w, onto, head, base } = history([{ "t.txt": "t\n" }], [{ "p.txt": "p\n" }]);
    await inWorld(w, async () => {
      const fetch = async (repo: Git.Repo) => {
        plain(w.s.dir, [
          "--git-dir",
          repo.gitDir,
          "fetch",
          "-q",
          w.w,
          "+refs/heads/*:refs/heads/*",
        ]);
      };
      let said = 0;
      const fetched = async () => {
        said++;
      };
      for (const [what, spec, ref] of [
        ["the trunk", specOf(head, base), "refs/heads/main"],
        ["the head", specOf(base, onto), "refs/heads/pr"],
      ] as const) {
        const work = join(w.s.dir, `work-${ref.split("/").pop()}`);
        mkdirSync(work);
        await expect(prepared({ work, fetch, fetched }, spec), what).rejects.toBeInstanceOf(Moved);
      }
      expect(said).toBe(0);
    });
  });
});

describe("hostile content in the repository", () => {
  it("runs nothing the repository's own files name", async () => {
    const outer = scratch();
    const marker = join(outer.dir, "ran");
    try {
      const hook = `#!/bin/sh\ntouch ${marker}\n`;
      const { w, onto, head } = history(
        [{ "t.txt": "t\n" }],
        [
          {
            "p.txt": "p\n",
            ".gitmodules": `[submodule "x"]\n\tpath = x\n\turl = ext::sh -c touch% ${marker}\n`,
            "hooks/post-commit": hook,
            "hooks/pre-commit": hook,
          },
        ],
      );
      await inWorld(w, async () => {
        const repo = await w.bare();
        expect(await replay(repo, rebase(onto, head))).toMatchObject({ _tag: "Clean" });
        // A driver the repository names and nothing configures: refused, and never run.
        const driven = history([{ "t.txt": "t\n" }], [{ "p.txt": "p\n" }], {
          ".gitattributes": `*.txt merge=evil\n`,
        });
        await inWorld(driven.w, async () => {
          expect(
            await replay(await driven.w.bare(), rebase(driven.onto, driven.head)),
          ).toMatchObject({ _tag: "Conflict" });
        });
        expect(existsSync(marker)).toBe(false);
      });
    } finally {
      outer.done();
    }
  });
});
