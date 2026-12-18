// The preparing phase's replay, against real repositories built here, each case held to what the
// Rust's job does with the same history: `git rebase -q <onto>` in a worktree (`Git::rebase`), run
// here on a copy of the history, with hooks off as the Rust runs it.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as Git from "../src/git.ts";
import { prepared } from "../src/prepare.ts";
import { COMMITTER, type Replay, replay } from "../src/replay.ts";
import { plain, scratch } from "./support.ts";

/** A worktree to build history in, and the Publisher's bare repository holding all of it. */
const world = () => {
  const s = scratch();
  const w = join(s.dir, "w");
  mkdirSync(w);
  plain(w, ["init", "-q", "-b", "main"]);
  const write = (path: string, text: string) => {
    mkdirSync(join(w, path, ".."), { recursive: true });
    writeFileSync(join(w, path), text);
  };
  const commit = (message: string, files: Record<string, string> = {}) => {
    for (const [path, text] of Object.entries(files)) write(path, text);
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

/** What the Rust's job gets: `git rebase -q onto` from `head`; its tree and commits, or a conflict. */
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

/** A head's tree and its commits' messages past `onto`, oldest first. */
const shape = (dir: string, onto: string, head: string) => ({
  tree: plain(dir, ["rev-parse", `${head}^{tree}`]),
  messages: plain(dir, ["log", "--reverse", "--format=%s", `${onto}..${head}`]),
});

const go = async (w: ReturnType<typeof world>, r: Replay) => replay(await w.bare(), r);

/** A trunk and a PR from one base: `trunk` and `pr` each a list of commits' files. */
const history = (
  trunk: ReadonlyArray<Record<string, string>>,
  pr: ReadonlyArray<Record<string, string>>,
) => {
  const w = world();
  const base = w.commit("base", {
    "shared.txt": "a\nb\nc\n",
    "keep.txt": "k\n",
    "f.dat": "1\n2\n3\n4\n5\n",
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

describe("a rebase's replay, before any agent", () => {
  it("is clean as the Rust's rebase is: the same tree, the same commits, their authors kept", async () => {
    const { w, onto, head } = history(
      [{ "t.txt": "trunk\n" }],
      [{ "p.txt": "one\n" }, { "q.txt": "two\n" }],
    );
    try {
      const repo = await w.bare();
      const r = await replay(repo, rebase(onto, head));
      expect(r).toMatchObject({ _tag: "Clean", replayed: 2 });
      const got = (r as { head: string }).head;
      const dir = w.s.dir;
      const at = (args: ReadonlyArray<string>) => plain(dir, ["--git-dir", repo.gitDir, ...args]);
      expect({
        tree: at(["rev-parse", `${got}^{tree}`]),
        messages: at(["log", "--reverse", "--format=%s", `${onto}..${got}`]),
      }).toEqual(rebased(w.w, onto, head));
      expect(at(["log", "-1", "--format=%an <%ae> %aI|%cn <%ce>", got])).toBe(
        `Test <test@example.com> 2026-01-01T00:00:00Z|${COMMITTER.name} <${COMMITTER.email}>`,
      );
    } finally {
      w.s.done();
    }
  });

  it("is a conflict where the Rust's rebase conflicts", async () => {
    const { w, onto, head } = history(
      [{ "shared.txt": "a\nfrom main\nc\n" }],
      [{ "shared.txt": "a\nfrom the pr\nc\n" }],
    );
    try {
      expect(await go(w, rebase(onto, head))).toMatchObject({ _tag: "Conflict" });
      expect(rebased(w.w, onto, head)).toBe("conflict");
    } finally {
      w.s.done();
    }
  });

  it("leaves a PR already on its trunk as it is, as the Rust's rebase does", async () => {
    const { w, base, head } = history([], [{ "p.txt": "one\n" }]);
    try {
      expect(await go(w, rebase(base, head))).toEqual({ _tag: "Clean", head, replayed: 0 });
      expect(rebased(w.w, base, head)).toEqual(shape(w.w, base, head));
    } finally {
      w.s.done();
    }
  });

  it("makes an empty PR its trunk's head, as the Rust's rebase does", async () => {
    const { w, onto, base } = history([{ "t.txt": "trunk\n" }], []);
    try {
      expect(await go(w, rebase(onto, base))).toEqual({ _tag: "Clean", head: onto, replayed: 0 });
      expect(rebased(w.w, onto, base)).toEqual(shape(w.w, onto, onto));
    } finally {
      w.s.done();
    }
  });

  it("drops a commit the trunk already has, and one that becomes empty, as the Rust's rebase does", async () => {
    // The trunk has the PR's first change as it is (same patch), and its second's change made
    // together with another file's (another patch): replayed, the second changes nothing.
    const { w, onto, head } = history(
      [{ "p.txt": "one\n" }, { "keep.txt": "k\nmore\n", "g.txt": "g\n" }],
      [{ "p.txt": "one\n" }, { "keep.txt": "k\nmore\n" }, { "own.txt": "mine\n" }],
    );
    try {
      const repo = await w.bare();
      const r = await replay(repo, rebase(onto, head));
      expect(r).toMatchObject({ _tag: "Clean", replayed: 1 });
      const got = (r as { head: string }).head;
      const at = (args: ReadonlyArray<string>) =>
        plain(w.s.dir, ["--git-dir", repo.gitDir, ...args]);
      expect({
        tree: at(["rev-parse", `${got}^{tree}`]),
        messages: at(["log", "--reverse", "--format=%s", `${onto}..${got}`]),
      }).toEqual(rebased(w.w, onto, head));
    } finally {
      w.s.done();
    }
  });

  it("drops a commit the trunk took and changed since, as the Rust's rebase does", async () => {
    const { w, onto, head } = history(
      [{ "shared.txt": "a\nB\nc\n" }, { "shared.txt": "a\nB2\nc\n" }],
      [{ "shared.txt": "a\nB\nc\n" }, { "own.txt": "mine\n" }],
    );
    try {
      const repo = await w.bare();
      const r = await replay(repo, rebase(onto, head));
      expect(r).toMatchObject({ _tag: "Clean", replayed: 1 });
      const got = (r as { head: string }).head;
      const at = (args: ReadonlyArray<string>) =>
        plain(w.s.dir, ["--git-dir", repo.gitDir, ...args]);
      expect({
        tree: at(["rev-parse", `${got}^{tree}`]),
        messages: at(["log", "--reverse", "--format=%s", `${onto}..${got}`]),
      }).toEqual(rebased(w.w, onto, head));
    } finally {
      w.s.done();
    }
  });

  it("merges by the attributes of what it goes onto, as the Rust's rebase does", async () => {
    // The trunk marks the file binary, and changes one end of it; the PR, the other end.
    const lines = (first: string, last: string) => `${first}\n2\n3\n4\n${last}\n`;
    const { w, onto, head } = history(
      [{ ".gitattributes": "*.dat merge=binary\n", "f.dat": lines("one", "5") }],
      [{ "f.dat": lines("1", "five") }],
    );
    try {
      expect(await go(w, rebase(onto, head))).toMatchObject({ _tag: "Conflict" });
      expect(rebased(w.w, onto, head)).toBe("conflict");
    } finally {
      w.s.done();
    }
  });

  it("keeps a commit that was empty to begin with, as the Rust's rebase does", async () => {
    const { w, onto, head } = history([{ "t.txt": "t\n" }], [{ "p.txt": "p\n" }, {}]);
    try {
      const repo = await w.bare();
      const r = await replay(repo, rebase(onto, head));
      expect(r).toMatchObject({ _tag: "Clean", replayed: 2 });
      const got = (r as { head: string }).head;
      const at = (args: ReadonlyArray<string>) =>
        plain(w.s.dir, ["--git-dir", repo.gitDir, ...args]);
      expect({
        tree: at(["rev-parse", `${got}^{tree}`]),
        messages: at(["log", "--reverse", "--format=%s", `${onto}..${got}`]),
      }).toEqual(rebased(w.w, onto, head));
    } finally {
      w.s.done();
    }
  });

  it("sends a PR with a merge commit to the JobBox, where the Rust's rebase would flatten it", async () => {
    const w = world();
    try {
      const base = w.commit("base", { "a.txt": "a\n" });
      const onto = w.commit("trunk", { "t.txt": "t\n" });
      plain(w.w, ["checkout", "-q", "-b", "side", base]);
      w.commit("side", { "s.txt": "s\n" });
      plain(w.w, ["checkout", "-q", "-b", "pr", base]);
      w.commit("pr", { "p.txt": "p\n" });
      plain(w.w, ["merge", "-q", "--no-edit", "side"]);
      const head = plain(w.w, ["rev-parse", "HEAD"]);
      expect(await go(w, rebase(onto, head))).toEqual({ _tag: "Conflict", why: "a merge commit" });
      // On purpose unlike the Rust: its rebase drops the merge and replays the rest, clean.
      expect(rebased(w.w, onto, head)).not.toBe("conflict");
    } finally {
      w.s.done();
    }
  });

  it("sends whatever it cannot be sure of to the JobBox, never as clean", async () => {
    const cases: ReadonlyArray<[string, Partial<Replay>, Record<string, string>]> = [
      ["a stack layer", { upstream: "x" }, {}],
      ["an update that merges", { update: "merge" }, {}],
      ["a merge driver", {}, { ".gitattributes": "*.txt merge=ours-script\n" }],
      ["a filter", {}, { ".gitattributes": "*.txt filter=lfs\n" }],
    ];
    for (const [what, more, files] of cases) {
      const { w, onto, head } = history([{ "t.txt": "t\n" }], [{ "p.txt": "p\n", ...files }]);
      try {
        const r = await go(w, { ...rebase(onto, head), ...more });
        expect(r._tag, what).toBe("Conflict");
      } finally {
        w.s.done();
      }
    }
    // An update that may merge: replayed when the branch holds no merge, as the Rust rebases it.
    const { w, onto, head } = history([{ "t.txt": "t\n" }], [{ "p.txt": "p\n" }]);
    try {
      expect(await go(w, { ...rebase(onto, head), update: "either" })).toMatchObject({
        _tag: "Clean",
      });
    } finally {
      w.s.done();
    }
  });

  it("runs nothing a hostile configuration or the repository's attributes name", async () => {
    const { w, onto, head } = history([{ "t.txt": "t\n" }], [{ "p.txt": "p\n" }]);
    const home = join(w.s.dir, "home");
    const marker = join(w.s.dir, "ran");
    mkdirSync(home);
    // A global configuration naming a merge driver, a hook path, and attributes that use it.
    writeFileSync(join(home, "attributes"), "* merge=evil\n");
    writeFileSync(
      join(home, ".gitconfig"),
      `[merge "evil"]\n\tdriver = touch ${marker}\n[core]\n\tattributesFile = ${join(home, "attributes")}\n\thooksPath = ${home}\n`,
    );
    const was = process.env.HOME;
    process.env.HOME = home;
    try {
      expect(Git.env()).toMatchObject({
        HOME: home,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      });
      expect(await go(w, rebase(onto, head))).toMatchObject({ _tag: "Clean" });
      expect(existsSync(marker)).toBe(false);
    } finally {
      process.env.HOME = was;
      w.s.done();
    }
  });

  it("refuses a trunk fetched at another commit than the spec's", async () => {
    const { w, onto, head, base } = history([{ "t.txt": "t\n" }], [{ "p.txt": "p\n" }]);
    try {
      const spec = {
        phase: "preparing" as const,
        repo: "o/r",
        pr: 5,
        head,
        onto: base,
        upstream: null,
        update: "rebase" as const,
        refs: { head: "refs/heads/pr", onto: "refs/heads/main", upstream: null },
      };
      // The trunk moved on to `onto` between the spec and the fetch.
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
      const work = join(w.s.dir, "work");
      mkdirSync(work);
      await expect(prepared({ work, fetch }, spec)).rejects.toThrow(
        `refs/heads/main was fetched at ${onto}, not ${base}`,
      );
      const again = join(w.s.dir, "again");
      mkdirSync(again);
      expect(await prepared({ work: again, fetch }, { ...spec, onto })).toMatchObject({
        _tag: "Clean",
      });
    } finally {
      w.s.done();
    }
  });
});
