// A path the walk finds is the bytes git stores, decoded one to one, so two different stored names
// never compare as one; and the names that would let two tree entries make one path never import.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Budget } from "@mergeloop/job";
import { describe, expect, it } from "vitest";
import { Bundle, Git, Trees } from "../src/index.ts";
import { plain, scratch } from "./support.ts";

const walk = () => Budget.of("walk", { bytes: 1 << 20, entries: 1000, ms: 60_000 });

describe("a path the walk finds", () => {
  it("is each name's own bytes: no normalising, case folding, separator or newline rewriting", async () => {
    const s = scratch();
    const repo = await Git.init(join(s.dir, "r.git"));
    const objects = new Trees.Objects(repo);
    const git = (args: ReadonlyArray<string>, input?: string) =>
      plain(s.dir, ["--git-dir", repo.gitDir, ...args], input);
    try {
      const blob = git(["hash-object", "-w", "--stdin"], "x");
      const names = [
        "é", // é, composed
        "é", // é, decomposed
        "A",
        "a",
        "a\\b",
        "a\nb",
        "b﻿",
        "﻿",
      ];
      const target = git(
        ["mktree", "-z"],
        names.map((n) => `100644 blob ${blob}\t${n}\0`).join(""),
      );
      const listed = spawnSync(
        "git",
        ["--git-dir", repo.gitDir, "diff-tree", "-r", "--name-only", "--no-renames", "-z"].concat(
          git(["mktree"], ""),
          target,
        ),
      )
        .stdout.toString("latin1")
        .split("\0")
        .filter((p) => p !== "");
      const found: Array<string> = [];
      await Trees.diff(objects, git(["mktree"], ""), target, walk(), (c) => found.push(c.path));
      expect(found.map((p) => Buffer.from(p, "utf8").toString("latin1"))).toEqual(listed);
      expect(new Set(found).size).toBe(names.length);
    } finally {
      await objects.close();
      s.done();
    }
  });
});

/** The import of a bundle of one commit whose tree has one entry, named `name`. */
const imported = async (name: string) => {
  const s = scratch();
  try {
    const source = join(s.dir, "source.git");
    plain(s.dir, ["init", "-q", "--bare", source]);
    const blob = plain(source, ["hash-object", "-w", "--stdin"], "payload");
    // mktree refuses these names, so the tree's bytes are written directly.
    const tree = plain(
      source,
      ["hash-object", "--literally", "-w", "-t", "tree", "--stdin"],
      Buffer.concat([Buffer.from(`100644 ${name}\0`), Buffer.from(blob, "hex")]),
    );
    const commit = plain(source, ["commit-tree", tree, "-m", "names"]);
    const pack = spawnSync("git", ["--git-dir", source, "pack-objects", "--stdout", "-q"], {
      input: `${commit}\n${tree}\n${blob}\n`,
    }).stdout;
    const bundle = join(s.dir, "result.bundle");
    writeFileSync(
      bundle,
      Buffer.concat([Buffer.from(`# v2 git bundle\n${commit} refs/heads/result\n\n`), pack]),
    );
    const repo = await Git.init(join(s.dir, "destination.git"));
    return await Bundle.importBundle(repo, bundle, 1);
  } finally {
    s.done();
  }
};

describe("a tree entry's name that would make another entry's path", () => {
  it.each([
    ["holds a `/`", ".github/workflows/ci.yml", /fullPathname/],
    ["is empty", "", /empty filename/],
    ["is `.`", ".", /hasDot/],
    ["is `..`", "..", /hasDotdot/],
  ])("%s: refused at the import", async (_, name, why) => {
    await expect(imported(name)).rejects.toThrow(why);
  });

  it("is not refused for a name of its own, so the four above fail for their name alone", async () => {
    expect(await imported("ci.yml")).toMatch(/^[0-9a-f]{40}$/);
  });
});
