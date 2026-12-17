// An answer as its reader takes it, made so where the job makes it: within `ANSWER_MAX`
// characters, and an answer of nothing but byte order marks and white space taken for none. Each
// differs from the Rust on purpose: it wrote the answer whole, which the reader refused. No NUL
// reaches it either, as each agent's driver makes its text keepable.
import {
  chmodSync,
  existsSync,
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

const fixtures = new URL("./fixtures/", import.meta.url).pathname;
const review = (
  JSON.parse(readFileSync(join(fixtures, "git/repos.json"), "utf8")) as Record<
    string,
    Record<string, string>
  >
).review as Record<string, string>;

const TASK = {
  type: "question",
  finding: { title: "t", file: "a.txt", line: 5, confidence: 80, lean: "change", finding: "f" },
  question: "Why?",
  sent_back: true,
};

/** What a job whose agent answers `text` leaves: its result, and its answer if any. */
const answering = async (text: string) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "mergeloop-answer-bound-")));
  const saved = { ...process.env };
  try {
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(tmp, "reply.jsonl"),
      `{"type": "assistant"}\n${JSON.stringify({ type: "result", result: text })}\n`,
    );
    writeFileSync(join(bin, "claude"), `#!/bin/sh\ncat '${join(tmp, "reply.jsonl")}'\n`);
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
        task: TASK,
        update: "rebase",
      }),
      out,
    );
    const result = readFileSync(join(out, "result.json"));
    const answered = join(out, "answer.md");
    const answer = existsSync(answered) ? readFileSync(answered) : undefined;
    const checked = Handed.check(
      { type: "question" },
      answer === undefined
        ? { "result.json": result }
        : { "result.json": result, "answer.md": answer },
    );
    return {
      result: JSON.parse(result.toString()) as {
        outcome: { type: string; reason?: string };
        events: Array<{ kind: string }>;
      },
      answer: answer?.toString(),
      checked,
    };
  } finally {
    process.env = saved;
    rmSync(tmp, { recursive: true, force: true });
  }
};

describe("an answer", () => {
  it("at its reader's bound is kept whole", async () => {
    const text = `${"a".repeat(Handed.ANSWER_MAX - 19)}\nVERDICT: withdrawn`;
    const { answer, checked } = await answering(text);
    expect([...text].length).toBe(Handed.ANSWER_MAX);
    expect(answer).toBe(text);
    expect(checked._tag).toBe("Accepted");
  }, 60_000);

  it("past it is cut to it, unlike the Rust's: its reader takes it, its verdict cut off with the rest", async () => {
    const text = `${"☃".repeat(Handed.ANSWER_MAX)}\nVERDICT: withdrawn`;
    const { result, answer, checked } = await answering(text);
    expect(result.outcome.type).toBe("done");
    expect([...(answer ?? "")].length).toBe(Handed.ANSWER_MAX);
    expect(answer?.includes("VERDICT")).toBe(false);
    expect(
      answer?.endsWith("(This answer was cut here: it was longer than its reader takes.)"),
    ).toBe(true);
    expect(checked._tag).toBe("Accepted");
  }, 60_000);

  it("holding a NUL holds U+FFFD in its place, as its agent's driver makes it: its reader takes it", async () => {
    const { answer, checked } = await answering("It is\u0000 fine.\nVERDICT: stands");
    expect(answer).toBe("It is� fine.\nVERDICT: stands");
    expect(checked._tag).toBe("Accepted");
  }, 60_000);

  it("of byte order marks and white space alone is none, unlike the Rust's: the job fails as answering nothing", async () => {
    const { result, answer, checked } = await answering("﻿ ﻿\n");
    expect(result.outcome).toEqual({ type: "failed", reason: "the agent answered nothing" });
    expect(result.events.map((e) => e.kind)).toEqual(["unreviewed"]);
    expect(answer).toBeUndefined();
    expect(checked._tag).toBe("Accepted");
  }, 60_000);
});
