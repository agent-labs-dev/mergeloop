import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { JobSpec } from "@mergeloop/protocol";
import * as Schema from "effect/Schema";
import * as Job from "../src/job.ts";

describe("job output paths", () => {
  it("writes the result and bundle to an output directory relative to the caller", async () => {
    const out = mkdtempSync(join(process.cwd(), "job-relative-output-"));
    const fixtures = new URL("./fixtures/git/", import.meta.url).pathname;
    const repos = JSON.parse(readFileSync(join(fixtures, "repos.json"), "utf8"));
    const spec = Schema.decodeUnknownSync(JobSpec)({
      repo: "o/r",
      clone_url: join(fixtures, "repos/linear.bundle"),
      token: "",
      head_ref: "refs/heads/pr",
      head_sha: repos.linear.pr,
      trunk: "main",
      trunk_sha: repos.linear.main,
      pr_title: "t",
      pr_body: "",
      verify: [],
      resolver: { model: "m", effort: "medium", timeout_secs: 60, max_turns: 5, api: null },
    });
    try {
      await Job.runTo(spec, relative(process.cwd(), out));
      const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
      expect(result.outcome).toEqual({ type: "done" });
      expect(existsSync(join(out, "result.bundle"))).toBe(true);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 300_000);
});
