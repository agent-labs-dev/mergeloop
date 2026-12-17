// What a deep review writes, where it differs from the Rust on purpose: three reviewers' places
// merged onto one finding are held to the bound one reviewer's are, so its review passes the check
// the runner reads it with.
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
import * as Handed from "../src/handed.ts";
import * as Job from "../src/job.ts";
import { PLACES_MAX } from "../src/reply.ts";

const fixtures = new URL("./fixtures/", import.meta.url).pathname;
const review = (
  JSON.parse(readFileSync(join(fixtures, "git/repos.json"), "utf8")) as Record<
    string,
    Record<string, string>
  >
).review as Record<string, string>;

/** A reply with one finding at `line`, with twelve other places of its own. */
const reply = (seat: number, line: number) =>
  JSON.stringify({
    type: "result",
    result: JSON.stringify({
      summary: `seat ${seat}`,
      findings: [
        {
          kind: "other",
          title: "Repeated issue",
          file: "a.txt",
          line,
          confidence: 90,
          lean: "fine",
          finding: "f",
          also_at: Array.from({ length: 12 }, (_, i) => ({ file: `s${seat}_${i}.txt`, line: 1 })),
        },
      ],
    }),
  });

describe("a deep review's merged findings", () => {
  it(`keep at most ${PLACES_MAX} other places each, where the Rust keeps them all`, async () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "mergeloop-deep-")));
    const saved = { ...process.env };
    try {
      const bin = join(tmp, "bin");
      mkdirSync(bin);
      const seats = [1, 2, 3]
        .map(
          (s) =>
            `${s}) cat <<'LINE'\n{"type": "assistant"}\n${reply(s, s === 2 ? 6 : 5)}\nLINE\n;;`,
        )
        .join("\n");
      writeFileSync(join(bin, "claude"), `#!/bin/sh\ncase "\${PWD##*seat}" in\n${seats}\nesac\n`);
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
          task: { type: "review", depth: "deep" },
          update: "rebase",
        }),
        out,
      );
      const files = {
        "result.json": readFileSync(join(out, "result.json")),
        "review.json": readFileSync(join(out, "review.json")),
      };
      const written = JSON.parse(files["review.json"].toString()) as {
        findings: Array<{ also_at: Array<unknown> }>;
      };
      expect(written.findings).toHaveLength(1);
      expect(written.findings[0]?.also_at).toHaveLength(PLACES_MAX);
      expect(Handed.check({ type: "review" }, files)._tag).toBe("Accepted");
    } finally {
      process.env = saved;
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
