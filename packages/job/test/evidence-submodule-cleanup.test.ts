// Evidence that builds a submodule must not leave its edits for the next command.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Review } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Evidence from "../src/evidence.ts";

const bundle = new URL("./fixtures/git/repos/review.bundle", import.meta.url).pathname;
const finding = (command: string): Review.Finding =>
  Schema.decodeUnknownSync(Review.Finding)({
    title: "submodule cleanup",
    confidence: 80,
    lean: "change",
    finding: "Each command starts at the head alone.",
    evidence: { command, files: [] },
  });

const withSubmodule = async (body: (wt: string, head: string) => Promise<void>) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "evidence-submodule-")));
  try {
    const wt = join(tmp, "repo");
    execFileSync("git", ["clone", "-q", bundle, wt]);
    const git = (...args: Array<string>) =>
      execFileSync("git", args, { cwd: wt }).toString().trim();
    git("checkout", "-q", "--detach", "origin/pr");
    git("-c", "protocol.file.allow=always", "submodule", "add", "-q", bundle, "dep");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "submodule");
    const head = git("rev-parse", "HEAD");
    git("submodule", "deinit", "-f", "--", "dep");
    await body(wt, head);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

const populate =
  "git -c protocol.file.allow=always submodule update --init --quiet && printf 'changed by evidence\\n' > dep/a.txt && touch dep/leftover.txt";

describe("evidence that populates and changes a tracked submodule", () => {
  it("does not contaminate the next finding's command", async () => {
    await withSubmodule(async (wt, head) => {
      const taken = await Evidence.takePatches(head, wt, [
        finding(populate),
        finding('test ! -e dep/leftover.txt && test -z "$(git status --porcelain)"'),
      ]);
      const ran = await Evidence.checkEvidence(head, wt, taken, () => {});
      expect(ran.map((f) => Option.getOrThrow(f.evidence).failed)).toEqual([false, false]);
    });
  });

  it("is cleaned by the final reset", async () => {
    await withSubmodule(async (wt, head) => {
      const taken = await Evidence.takePatches(head, wt, [finding(populate)]);
      const ran = await Evidence.checkEvidence(head, wt, taken, () => {});
      expect(Option.getOrThrow(ran[0]?.evidence ?? Option.none()).failed).toBe(false);
      expect(execFileSync("git", ["status", "--porcelain"], { cwd: wt }).toString()).toBe("");
      expect(existsSync(join(wt, "dep/leftover.txt"))).toBe(false);
    });
  });
});
