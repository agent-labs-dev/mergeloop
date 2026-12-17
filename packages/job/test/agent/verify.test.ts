// A verifier: the agent run on a claim, reading only, within the time its panel gives it.
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import type { ResolverSpec } from "@mergeloop/protocol";
import * as Option from "effect/Option";
import * as Claude from "../../src/agent/claude.ts";
import { agentOf } from "../../src/agent/resolver.ts";

const spec = {
  provider: "anthropic",
  model: "m",
  effort: "medium",
  timeout_secs: 60,
  max_turns: 5,
  api: Option.some({ base_url: "http://127.0.0.1:9", token: "job-token", on_plan: false }),
} as unknown as ResolverSpec;

/** A fake `claude` on PATH that keeps its arguments, waits `wait` seconds, and answers. */
const withClaude = async (
  wait: number,
  body: (env: Record<string, string>, dir: string) => Promise<void>,
) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mergeloop-verify-")));
  try {
    const result = JSON.stringify({ type: "result", result: "Read.\nVERDICT: holds" });
    writeFileSync(
      join(dir, "claude"),
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/args"\nsleep ${wait}\nprintf '%s\\n' '${result}'\n`,
    );
    chmodSync(join(dir, "claude"), 0o755);
    await body({ PATH: `${dir}:/usr/bin:/bin`, HOME: dir }, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("a verifier", () => {
  it("may only read: the tools it is given are a review's question's, not an edit's", async () => {
    await withClaude(0, async (env, dir) => {
      const run = await agentOf(spec, env).verify(dir, "p", join(dir, "t.jsonl"), 30_000);
      expect(run.outcome).toEqual({ _tag: "Resolved" });
      const args = readFileSync(join(dir, "args"), "utf8").split("\n");
      expect(args).toContain(Claude.allowedTools("Read"));
      expect(args).not.toContain(Claude.allowedTools("Edit"));
    });
  });

  it("ends at its own timeout when its panel gives it longer, as the Rust's does", async () => {
    await withClaude(5, async (env, dir) => {
      const started = performance.now();
      const run = await agentOf({ ...spec, timeout_secs: 1 }, env).verify(
        dir,
        "p",
        join(dir, "t.jsonl"),
        30_000,
      );
      expect(run.outcome._tag).toBe("TimedOut");
      expect(performance.now() - started).toBeLessThan(4_000);
    });
  });

  it("ends as timed out once the time its panel gave it is up", async () => {
    await withClaude(5, async (env, dir) => {
      const started = performance.now();
      const run = await agentOf(spec, env).verify(dir, "p", join(dir, "t.jsonl"), 300);
      expect(run.outcome._tag).toBe("TimedOut");
      expect(performance.now() - started).toBeLessThan(4_000);
    });
  });
});
