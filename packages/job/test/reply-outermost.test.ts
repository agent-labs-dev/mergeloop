import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Reply from "../src/reply.ts";

describe("parseReview preserves outermost object boundaries", () => {
  const example = { summary: "An embedded example", findings: [] };
  const actual = JSON.stringify({
    summary: "The actual review",
    findings: [
      {
        title: "A real bug",
        confidence: 80,
        lean: "change",
        finding: "The author needs to fix this",
      },
    ],
    example,
  });

  for (const [name, invalid] of [
    ["a lone surrogate", '"bad":"\\ud800"'],
    ["an overflowing number", '"bad":1e500'],
    ["excessive nesting", `"bad":${"[".repeat(127)}${"]".repeat(127)}`],
  ]) {
    it(`does not replace a review containing ${name} with its embedded example`, () => {
      // Each outer object is syntactically valid JSON, but serde refuses to lex it.
      const text = `${actual.slice(0, -1)},${invalid}}`;
      expect(Reply.parseReview({ _tag: "Resolved" }, text)).toEqual(
        Result.fail({ _tag: "Failed", message: "the agent's review does not parse" }),
      );
    });
  }

  it("still reads the review that follows an object serde refuses", () => {
    const text = `{"bad":"\\ud800","example":${JSON.stringify(example)}} then ${JSON.stringify({ summary: "The review", findings: [] })}`;
    expect(Reply.parseReview({ _tag: "Resolved" }, text)).toEqual(
      Result.succeed({ summary: "The review", findings: [] }),
    );
  });

  it("still reads a review inside braces that are prose, whatever the prose holds", () => {
    const review = JSON.stringify({ summary: "The review", findings: [] });
    for (const prose of ["note", "- 1e500", "\\ud800"]) {
      expect(Reply.parseReview({ _tag: "Resolved" }, `{ ${prose} ${review} }`)).toEqual(
        Result.succeed({ summary: "The review", findings: [] }),
      );
    }
  });
});
