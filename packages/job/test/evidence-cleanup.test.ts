// Every evidence command must see the head alone, including after a command clones a repository.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Review } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Evidence from "../src/evidence.ts";

const fixtures = new URL("./fixtures/git/", import.meta.url).pathname;
const finding = (command: string): Review.Finding =>
  Schema.decodeUnknownSync(Review.Finding)({
    title: "evidence cleanup",
    confidence: 80,
    lean: "change",
    finding: "Each command starts at the head alone.",
    evidence: { command, files: [] },
  });

const withReview = async (body: (wt: string, head: string) => Promise<void>) => {
  const repos = JSON.parse(readFileSync(join(fixtures, "repos.json"), "utf8")) as Record<
    string,
    Record<string, string>
  >;
  const head = repos.review?.pr as string;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "evidence-cleanup-")));
  try {
    execFileSync("git", ["clone", "-q", join(fixtures, "repos/review.bundle"), "repo"], {
      cwd: tmp,
    });
    const wt = join(tmp, "repo");
    execFileSync("git", ["checkout", "-q", "--detach", head], { cwd: wt });
    await body(wt, head);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

describe("evidence that leaves a nested repository", () => {
  it("does not change what the next finding's command sees", async () => {
    await withReview(async (wt, head) => {
      const taken = await Evidence.takePatches(head, wt, [
        finding("git init -q leftover"),
        finding("test ! -e leftover"),
      ]);
      const ran = await Evidence.checkEvidence(head, wt, taken, () => {});
      expect(ran.map((f) => Option.getOrThrow(f.evidence).failed)).toEqual([false, false]);
    });
  });

  it("is removed by the final reset", async () => {
    await withReview(async (wt, head) => {
      const taken = await Evidence.takePatches(head, wt, [finding("git init -q leftover")]);
      await Evidence.checkEvidence(head, wt, taken, () => {});
      expect(existsSync(join(wt, "leftover"))).toBe(false);
    });
  });
});
