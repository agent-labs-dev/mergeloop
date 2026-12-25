// A job's result holds every string within the bound its reader holds it to: a fix whose agent
// proposes a title at the marker's own bound fails with a reason that still fits. The Rust writes
// the reason whole; here it is cut, and its reader takes the result.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { JobSpec } from "@mergeloop/protocol";
import * as Schema from "effect/Schema";
import * as Fix from "../src/fixTask.ts";
import * as Handed from "../src/handed.ts";
import * as Job from "../src/job.ts";
import { MAX_MARKER_VALUE, RETITLE } from "../src/markers.ts";

const fixtures = new URL("./fixtures/", import.meta.url).pathname;
const review = (
  JSON.parse(readFileSync(join(fixtures, "git/repos.json"), "utf8")) as Record<
    string,
    Record<string, string>
  >
).review as Record<string, string>;

describe("a fix's result", () => {
  it("fails with a reason its reader takes, when the agent proposes a title at the marker's bound", async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "mergeloop-fix-bound-")));
    const saved = { ...process.env };
    try {
      const bin = join(tmp, "bin");
      mkdirSync(bin);
      const title = "t".repeat(MAX_MARKER_VALUE);
      const result = JSON.stringify({ type: "result", result: `${RETITLE} ${title}` });
      writeFileSync(
        join(bin, "claude"),
        `#!/bin/sh\nprintf 'edited\\n' > a.txt\necho '{"type": "assistant"}'\ncat <<'LINE'\n${result}\nLINE\n`,
      );
      chmodSync(join(bin, "claude"), 0o755);
      process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
      const out = join(tmp, "out");
      await Job.runTo(
        Schema.decodeUnknownSync(JobSpec)({
          repo: "o/r",
          clone_url: join(fixtures, "git/repos/review.bundle"),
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
          task: { type: "fix_checks", failures: [{ name: "test", details: "1 failed" }] },
          update: "rebase",
        }),
        out,
      );
      const text = readFileSync(join(out, "result.json"));
      const { outcome } = JSON.parse(text.toString()) as {
        outcome: { type: string; reason: string };
      };
      expect(outcome.type).toBe("failed");
      expect(outcome.reason.startsWith(Fix.RETITLED)).toBe(true);
      expect(Buffer.byteLength(outcome.reason)).toBeLessThanOrEqual(MAX_MARKER_VALUE);
      expect(Handed.check({ type: "fix_checks" }, { "result.json": text })._tag).toBe("Accepted");
    } finally {
      process.env = saved;
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
