// The review job, where it is not yet the Rust's: a review of three reviewers, and a change only a
// panel's votes could show, each fail with a reason that says so rather than write a review the
// Rust's would not.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { JobSpec } from "@mergeloop/protocol";
import * as Schema from "effect/Schema";
import * as Job from "../src/job.ts";

const fixtures = new URL("./fixtures/", import.meta.url).pathname;
const GIT = execFileSync("sh", ["-c", "command -v git"]).toString().trim();

/** What a review job of `task` ends as, its agent answering `reply`. */
const outcomeOf = async (task: Record<string, unknown>, reply: string) => {
  const repos = JSON.parse(readFileSync(join(fixtures, "git/repos.json"), "utf8")) as Record<
    string,
    Record<string, string>
  >;
  const review = repos.review as Record<string, string>;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "review-task-")));
  const saved = { ...process.env };
  try {
    execFileSync(
      "git",
      ["clone", "-q", "--mirror", join(fixtures, "git/repos/review.bundle"), "origin.git"],
      {
        cwd: tmp,
      },
    );
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    symlinkSync(GIT, join(bin, "git"));
    const result = JSON.stringify({ type: "result", result: reply, modelUsage: {} });
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh\ncat <<'LINE'\n{"type": "assistant"}\n${result}\nLINE\n`,
    );
    chmodSync(join(bin, "claude"), 0o755);
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    process.env.HOME = tmp;
    const out = join(tmp, "out");
    await Job.runTo(
      Schema.decodeUnknownSync(JobSpec)({
        repo: "o/r",
        clone_url: join(tmp, "origin.git"),
        token: "",
        head_ref: "refs/heads/pr",
        head_sha: review.pr,
        trunk: "main",
        trunk_sha: review.main,
        base_ref: null,
        upstream: null,
        pr_title: "t",
        pr_body: "",
        verify: [],
        leave_conflicts: false,
        resolver: {
          provider: "anthropic",
          model: "claude-opus-5-5",
          effort: "medium",
          timeout_secs: 60,
          max_turns: 5,
          api: { base_url: "http://127.0.0.1:9", token: "job-token", on_plan: false },
        },
        task: { type: "review", ...task },
        update: "rebase",
      }),
      out,
    );
    return JSON.parse(readFileSync(join(out, "result.json"), "utf8")).outcome;
  } finally {
    process.env = saved;
    rmSync(tmp, { recursive: true, force: true });
  }
};

describe("a review the job program does not run yet", () => {
  it("of three reviewers fails, saying so", async () => {
    expect(await outcomeOf({ depth: "deep" }, '{"summary":"x","findings":[]}')).toEqual({
      type: "failed",
      reason: "a review of 3 reviewers is not part of this job program yet",
    });
  });

  it("with a security change only a panel's votes could show fails, saying so", async () => {
    const reply = JSON.stringify({
      summary: "x",
      findings: [
        {
          kind: "security",
          title: "A hole",
          file: "a.txt",
          line: 5,
          confidence: 90,
          lean: "change",
          finding: "f",
        },
      ],
    });
    expect(await outcomeOf({ depth: "standard" }, reply)).toEqual({
      type: "failed",
      reason: "f1 want a panel's votes, which are not part of this job program yet",
    });
  });
});
