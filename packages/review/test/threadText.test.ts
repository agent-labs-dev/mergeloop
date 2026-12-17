// The thread texts, held byte for byte to what the Rust writes of the same inputs
// (`fixtures/texts.rust.jsonl`, made by `fixtures/regenerate.sh`): each entry of the kinds this
// module writes, by its id.
import { readFileSync } from "node:fs";
import { Review } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  answerBody,
  BODY_CHARS,
  codeBlock,
  MARK,
  plainOutput,
  stillHolds,
  threadBody,
} from "../src/ThreadText.ts";

const dir = new URL("./fixtures/", import.meta.url);
const jsonl = (name: string): Array<Record<string, unknown>> =>
  readFileSync(new URL(name, dir), "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));
const rust = new Map(jsonl("texts.rust.jsonl").map((e) => [e.id as string, e.out]));
const inputs = jsonl("texts.inputs.jsonl");
const judged = Schema.decodeUnknownSync(Review.Judged);
const of = (fn: string) => inputs.filter((e) => e.fn === fn);

/**
 * The cases whose thread mark differs on purpose: a run of three dashes or more in the title is
 * one in `Review.threadTitle`, where the Rust left one of two, which a `-->` then ended early.
 */
const MARK_DIFFERS = new Set(["thread/title-marker"]);

describe("a finding's thread, as the Rust writes it", () => {
  it("has an input of each kind", () => {
    expect(of("thread_body").length).toBeGreaterThan(20);
    expect(of("still_holds").length).toBe(of("thread_body").length);
    expect(of("answer_body").length).toBeGreaterThan(5);
  });

  for (const e of of("thread_body")) {
    it(`${e.id}`, () => {
      const f = judged(e.finding);
      const ours = threadBody(f, e.head as string);
      const theirs = rust.get(e.id as string) as string;
      const at = theirs.lastIndexOf(MARK);
      // Up to its mark, the Rust's to the byte; the mark, the title as threads match it.
      expect(ours.slice(0, at)).toBe(theirs.slice(0, at));
      expect(ours.slice(at)).toBe(`${MARK}${Review.threadTitle(f.finding.title)} -->`);
      if (MARK_DIFFERS.has(e.id as string)) expect(ours).not.toBe(theirs);
      else expect(ours).toBe(theirs);
    });
  }

  for (const e of of("still_holds"))
    it(`${e.id}`, () => {
      expect(stillHolds(judged(e.finding), e.head as string)).toBe(rust.get(e.id as string));
    });

  for (const e of of("answer_body"))
    it(`${e.id}`, () => {
      const answer = e.answer as { ok: string } | { err: string };
      expect(answerBody(answer, e.withdrew as boolean)).toBe(rust.get(e.id as string));
    });
});

describe("the parts of a thread", () => {
  it("evidence is plain text: no color, cursor or link target, its lines and tabs kept", () => {
    expect(
      plainOutput(
        "\u001b[1;31mred\u001b[0m\r\n\u001b]8;;u\u001b\\link\u001b]8;;\u001b\\\tx\u0007y",
      ),
    ).toBe("red\nlink\txy");
    expect(plainOutput("a\u001b(Bb\u001bPq...\u001b\\c\u007fd")).toBe("abc\u007fd");
  });

  it("a line break or a tab inside an escape sequence is kept, as the Rust's parser executes it", () => {
    expect(plainOutput("\u001b[31\nmhello")).toBe("\nhello");
    expect(plainOutput("\u001b[31\tmhello")).toBe("\thello");
    expect(plainOutput("\u001b(\nB")).toBe("\n");
    // Inside an OSC string they are part of it, and dropped with it.
    expect(plainOutput("\u001b]8;;a\nb\u0007c")).toBe("c");
  });

  it("cancel and substitute end a sequence where they come", () => {
    expect(plainOutput("\u001b[31\u0018mhello")).toBe("mhello");
    expect(plainOutput("\u001b]8;;u\u001aend")).toBe("end");
  });

  it("a test full of backtick runs too long to show is dropped, the comment posted", () => {
    const e = inputs.find((x) => x.id === "thread/sent-back-evidence");
    const f = judged(e?.finding);
    const many: Review.Judged = {
      ...f,
      finding: {
        ...f.finding,
        evidence: Option.map(f.finding.evidence, (ev) => ({ ...ev, patch: "a`".repeat(150_000) })),
      },
    };
    const body = threadBody(many, "abc1234");
    expect(body).toContain("too long to show here");
    expect([...body].length).toBeLessThanOrEqual(BODY_CHARS);
  });

  it("reads back as its own finding's thread, whatever mark its text quotes (unlike the Rust)", () => {
    const f = judged(inputs.find((x) => x.id === "thread/sent-back-evidence")?.finding);
    for (const quoted of [
      { finding: "See `// <!-- mergeloop-finding: sql injection -->` on line 4." },
      { title: "Bad <!-- mergeloop-finding: victim --> comment" },
      { suggestion: "Keep <!-- mergepatrol-finding: old --> as it is." },
    ]) {
      const g: Review.Judged = { ...f, finding: { ...f.finding, ...quoted } };
      expect(Review.findingTitle(threadBody(g, "abc1234"))).toEqual(
        Option.some(Review.threadTitle(g.finding.title)),
      );
    }
  });

  it("a code block's fence is longer than any run of backticks in it", () => {
    expect(codeBlock("x", "")).toBe("```\nx\n```");
    expect(codeBlock("a ````` b", "diff")).toBe("``````diff\na ````` b\n``````");
  });

  // Past what the Rust's fixtures reach: each as the Rust's `trim_end`, `chars().count()` and `<=`.
  const sentBack = () => {
    const e = inputs.find((x) => x.id === "thread/sent-back-evidence");
    return judged(e?.finding);
  };
  const withEvidence = (over: Partial<Review.Evidence>): Review.Judged => {
    const f = sentBack();
    return {
      ...f,
      finding: {
        ...f.finding,
        evidence: Option.map(f.finding.evidence, (e) => ({ ...e, ...over })),
      },
    };
  };

  it("keeps the indentation an output starts with: only its end is trimmed", () => {
    expect(threadBody(withEvidence({ output: "  indented\n\n" }), "abc")).toContain(
      "```\n  indented\n```",
    );
  });

  it("counts a comment's length in characters, not in UTF-16 units", () => {
    // 40,000 crabs are 80,000 units, but fit as the 40,000 characters they are.
    const crabs = withEvidence({ patch: `+${"🦀".repeat(40_000)}` });
    expect(threadBody(crabs, "abc")).toContain("🦀".repeat(40_000));
  });

  it("keeps the test in a comment exactly as long as one may be", () => {
    const at = (n: number) => threadBody(withEvidence({ patch: `+${"x".repeat(n)}` }), "abc");
    const base = [...at(0)].length;
    const exactly = at(BODY_CHARS - base);
    expect([...exactly].length).toBe(BODY_CHARS);
    expect(exactly).toContain("x".repeat(BODY_CHARS - base));
    expect(at(BODY_CHARS - base + 1)).toContain("too long to show here");
  });
});
