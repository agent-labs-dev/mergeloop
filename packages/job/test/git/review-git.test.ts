// What a review reads with git: where it differs from the Rust on purpose (a path from a reply is a
// path, never a pattern; what git prints is bounded; a path with a NUL never reaches git), and the
// rules the shared fixture's repository does not reach.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Git from "../../src/git/git.ts";
import { OUTPUT_MAX } from "../../src/git/run.ts";

const fixtures = new URL("../fixtures/git/", import.meta.url).pathname;
const ENV = {
  PATH: process.env.PATH ?? "",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Ada",
  GIT_AUTHOR_EMAIL: "ada@example.com",
  GIT_COMMITTER_NAME: "Ada",
  GIT_COMMITTER_EMAIL: "ada@example.com",
};

/** A clone of the review repository at its PR, for `body`. */
const withReview = async (
  body: (wt: string, git: (...a: Array<string>) => string) => Promise<void>,
) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "review-git-")));
  try {
    const git = (...args: Array<string>) =>
      execFileSync("git", args, { cwd: join(tmp, "repo"), env: ENV }).toString();
    execFileSync("git", ["clone", "-q", join(fixtures, "repos", "review.bundle"), "repo"], {
      cwd: tmp,
      env: ENV,
    });
    git("checkout", "-q", "--detach", "origin/pr");
    await body(join(tmp, "repo"), git);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

describe("the paths a review names", () => {
  it("are literal: `[x].txt` is that file, not a pattern that matches `x.txt` too, as the Rust's is", async () => {
    await withReview(async (wt, git) => {
      writeFileSync(join(wt, "x.txt"), "x changed\n");
      git("commit", "-q", "-am", "change x.txt");
      // As the Rust asks git, the name is a pattern, and both files come back.
      const asPattern = git("diff", "--no-renames", "-U3", "origin/main", "HEAD", "--", "[x].txt");
      expect(asPattern).toContain("diff --git a/x.txt b/x.txt");
      const diff = await Git.diffFile(wt, "origin/main", "HEAD", "[x].txt");
      expect(diff).toContain("diff --git a/[x].txt b/[x].txt");
      expect(diff).not.toContain("x.txt b/x.txt");
    });
  });

  it("are refused before any git runs when they hold a NUL", async () => {
    await withReview(async (wt) => {
      await expect(Git.diffFile(wt, "origin/main", "HEAD", "a\0b")).rejects.toMatchObject({
        reason: "argument",
      });
      // A patch's too, though no file has such a name, where the Rust leaves it out.
      await expect(Git.patchOf(wt, "HEAD", ["a.txt", "a\0b"])).rejects.toMatchObject({
        reason: "argument",
      });
    });
  });

  it("take a patch of a literal path only: `[x].txt`, not `x.txt` beside it", async () => {
    await withReview(async (wt, git) => {
      writeFileSync(join(wt, "[x].txt"), "bracket patched\n");
      writeFileSync(join(wt, "x.txt"), "plain x patched\n");
      // What the agent staged itself, which a pattern would take too.
      writeFileSync(join(wt, "x.txt"), "plain x staged\n");
      git("add", "x.txt");
      writeFileSync(join(wt, "x.txt"), "plain x patched\n");
      const patch = await Git.patchOf(wt, "HEAD", ["[x].txt"]);
      expect(patch).toContain("+bracket patched");
      expect(patch).not.toContain("plain x");
      // Nothing but the file named is staged for it.
      expect(git("diff", "--cached", "--name-only")).toBe("[x].txt\nx.txt\n");
      expect(git("diff", "--cached", "x.txt")).toContain("+plain x staged");
    });
  });

  it("look for an absolute path where it is, as the Rust's do, and git refuses it", async () => {
    await withReview(async (wt) => {
      const outside = join(wt, "..", "outside.txt");
      writeFileSync(outside, "outside\n");
      await expect(Git.patchOf(wt, "HEAD", [outside])).rejects.toMatchObject({ reason: "exit" });
    });
  });
});

describe("what a review takes and puts back", () => {
  it("is a binary patch for a binary file, which applies to the same bytes", async () => {
    await withReview(async (wt) => {
      const bytes = Buffer.from([0, 1, 2, 255, 0, 10, 13]);
      writeFileSync(join(wt, "blob.bin"), bytes);
      const patch = await Git.patchOf(wt, "HEAD", ["blob.bin"]);
      expect(patch).toContain("GIT binary patch");
      await Git.resetTo(wt, "HEAD");
      await Git.apply(wt, patch);
      expect(readFileSync(join(wt, "blob.bin")).equals(bytes)).toBe(true);
    });
  });

  it("is a tree reset to the head with a repository made in it gone, which the Rust's -fdx leaves", async () => {
    await withReview(async (wt, git) => {
      git("init", "-q", "made");
      writeFileSync(join(wt, "made", "f.txt"), "in a nested repository\n");
      await Git.resetTo(wt, "HEAD");
      expect(existsSync(join(wt, "made"))).toBe(false);
    });
  });

  it("is a tree reset to the head with every submodule uninitialised and its repository gone", async () => {
    await withReview(async (wt, git) => {
      const bundle = join(fixtures, "repos", "review.bundle");
      git("-c", "protocol.file.allow=always", "submodule", "add", "-q", bundle, "dep");
      git("commit", "-qm", "a submodule");
      git("submodule", "deinit", "-q", "-f", "--", "dep");
      // What a command can do to it: populate it, move it to another commit, change and add files.
      git("-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q");
      execFileSync("git", ["checkout", "-q", "--detach", "origin/main"], {
        cwd: join(wt, "dep"),
        env: ENV,
      });
      writeFileSync(join(wt, "dep", "a.txt"), "changed\n");
      writeFileSync(join(wt, "dep", "new.txt"), "new\n");
      await Git.resetTo(wt, "HEAD");
      expect(git("status", "--porcelain")).toBe("");
      expect(readdirSync(join(wt, "dep"))).toEqual([]);
      expect(existsSync(join(wt, ".git", "modules"))).toBe(false);
      expect(git("config", "--list", "--local")).not.toContain("submodule.");
    });
  });

  it("is a tree reset to the head with ignored files gone too", async () => {
    await withReview(async (wt) => {
      writeFileSync(join(wt, ".git", "info", "exclude"), "*.out\n");
      writeFileSync(join(wt, "build.out"), "left by a build\n");
      writeFileSync(join(wt, "loose.txt"), "untracked\n");
      await Git.resetTo(wt, "HEAD");
      expect(existsSync(join(wt, "build.out"))).toBe(false);
      expect(existsSync(join(wt, "loose.txt"))).toBe(false);
    });
  });

  it("is a diff with no NUL: one past where git looks for binary is U+FFFD, as the Rust's", async () => {
    await withReview(async (wt, git) => {
      writeFileSync(join(wt, "a.txt"), `${"x".repeat(10_000)}\nend\0\n`);
      git("commit", "-q", "-am", "late NUL");
      const diff = await Git.diffFile(wt, "origin/main", "HEAD", "a.txt");
      expect(diff).toContain("end\uFFFD");
      expect(diff).not.toContain("\0");
    });
  });
});

describe("what a review reads, bounded where the Rust reads it whole", () => {
  it(`fails a diff past ${OUTPUT_MAX} bytes, and reads a file past it as none`, async () => {
    await withReview(async (wt, git) => {
      // Written through a file: tens of MiB through a pipe into git can stall.
      const big = join(wt, "big.txt");
      writeFileSync(big, `${"x".repeat(1023)}\n`.repeat(OUTPUT_MAX / 1024 + 1));
      git("add", "big.txt");
      git("commit", "-q", "-m", "big");
      await expect(Git.diffFile(wt, "origin/main", "HEAD", "big.txt")).rejects.toMatchObject({
        reason: "output",
      });
      expect(await Git.showFile(wt, "HEAD", "big.txt")).toBeUndefined();
    });
  }, 60_000);
});
