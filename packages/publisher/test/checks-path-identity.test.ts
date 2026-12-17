import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { Checks, Git } from "../src/index.ts";
import { plain, scratch } from "./support.ts";

it.each(["rebase", "merge"] as const)(
  "refuses a %s that changes a protected file when the PR only owns its BOM-prefixed lookalike",
  async (update) => {
    const s = scratch();
    try {
      const work = join(s.dir, "work");
      plain(s.dir, ["init", "-q", "-b", "main", work]);
      let serial = 0;
      const commit = (files: Record<string, string>) => {
        for (const [name, value] of Object.entries(files)) {
          const path = join(work, name);
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, value);
        }
        plain(work, ["add", "-A"]);
        plain(work, ["commit", "-q", "-m", `commit ${++serial}`]);
        const oid = plain(work, ["rev-parse", "HEAD"]);
        plain(work, ["update-ref", `refs/keep/${serial}`, oid]);
        return oid;
      };
      const path = ".github/workflows/ci.yml";
      const lookalike = `\uFEFF${path}`;
      const base = commit({ [path]: "original workflow\n" });
      const head = commit({ [lookalike]: "a different file\n" });
      plain(work, ["checkout", "-q", "--detach", base]);
      const onto = commit({ "trunk.txt": "trunk\n" });
      let result: string;
      if (update === "rebase") {
        result = commit({ [path]: "unapproved workflow\n", [lookalike]: "a different file\n" });
      } else {
        plain(work, ["checkout", "-q", "--detach", head]);
        plain(work, ["merge", "-q", "--no-ff", "-m", "merge", onto]);
        writeFileSync(join(work, path), "unapproved workflow\n");
        plain(work, ["commit", "-q", "-a", "--amend", "--no-edit"]);
        result = plain(work, ["rev-parse", "HEAD"]);
        plain(work, ["update-ref", "refs/keep/result", result]);
      }
      plain(work, ["fsck", "--strict", "--no-dangling"]);
      const repo = await Git.init(join(s.dir, "publisher.git"));
      plain(s.dir, ["--git-dir", repo.gitDir, "fetch", "-q", work, "+refs/keep/*:refs/keep/*"]);
      await expect(
        Checks.check(repo, { type: "rebase", head, onto, update }, result),
      ).rejects.toThrow(Checks.Rejected);
    } finally {
      s.done();
    }
  },
);
