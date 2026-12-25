// Replayed metadata must round-trip every UTF-8 byte, including a leading U+FEFF.
import { join } from "node:path";
import { expect, it } from "vitest";
import * as Git from "../src/git.ts";
import { replay } from "../src/replay.ts";
import { plain, scratch } from "./support.ts";

it.each(["message", "name", "email"] as const)(
  "keeps a leading U+FEFF in the %s",
  async (field) => {
    const s = scratch();
    try {
      const source = join(s.dir, "source.git");
      plain(s.dir, ["init", "-q", "--bare", source]);
      const blob = plain(source, ["hash-object", "-w", "--stdin"], "base\n");
      const tree = plain(source, ["mktree"], `100644 blob ${blob}\tbase.txt\n`);
      const base = plain(source, ["commit-tree", tree, "-m", "base"]);
      // A divergent empty trunk commit forces the replay, rather than its already-on-trunk case.
      const onto = plain(source, ["commit-tree", tree, "-p", base, "-m", "trunk"]);
      const prBlob = plain(source, ["hash-object", "-w", "--stdin"], "PR\n");
      const prTree = plain(
        source,
        ["mktree"],
        `100644 blob ${blob}\tbase.txt\n100644 blob ${prBlob}\tpr.txt\n`,
      );
      const message = `${field === "message" ? "\uFEFF" : ""}subject\n`;
      const name = `${field === "name" ? "\uFEFF" : ""}Alice`;
      const email = `${field === "email" ? "\uFEFF" : ""}alice@example.com`;
      const head = plain(
        source,
        ["hash-object", "-t", "commit", "-w", "--stdin"],
        Buffer.from(
          `tree ${prTree}\nparent ${base}\nauthor ${name} <${email}> 1700000000 +0000\n` +
            `committer C <c@example.com> 1700000000 +0000\n\n${message}`,
        ),
      );
      plain(source, ["update-ref", "refs/heads/main", onto]);
      plain(source, ["update-ref", "refs/heads/pr", head]);
      const repo = await Git.init(join(s.dir, "repo.git"));
      plain(s.dir, ["--git-dir", repo.gitDir, "fetch", "-q", source, "+refs/heads/*:refs/heads/*"]);
      const result = await replay(repo, { head, onto, upstream: null, update: "rebase" });
      expect(result).toMatchObject({ _tag: "Clean" });
      if (result._tag !== "Clean") throw new Error(JSON.stringify(result));
      expect(result.commits).toHaveLength(1);
      expect(result.commits[0]).toEqual({ tree: prTree, message, author: { name, email } });
    } finally {
      s.done();
    }
  },
);
