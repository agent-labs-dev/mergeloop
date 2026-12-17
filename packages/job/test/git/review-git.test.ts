// What a review reads with git, where it differs from the Rust on purpose: a path from a reply is a
// path, never a pattern; what git prints is bounded; a path with a NUL never reaches git.
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
