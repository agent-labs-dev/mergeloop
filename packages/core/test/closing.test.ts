import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import { bodyClosingCommitIssues } from "../src/closing.ts";

describe("closing", () => {
  it("copiesWhatOnlyACommitCloses", () => {
    const cases: ReadonlyArray<[string, ReadonlyArray<string>, string | undefined]> = [
      ["What changed.", ["feat: x\n\nFixes #4371"], "What changed.\n\nCloses #4371"],
      ["", ["fix: y\n\ncloses: #2, resolves o/other#3."], "Closes #2\nCloses o/other#3"],
      ["Closes #5", ["fix: z\n\nFixes #5"], undefined],
      ["Fixes O/R#5", ["fix: z\n\nFixes #5"], undefined],
      ["Body", ["fix: z\n\nRefs #5, see #6"], undefined],
      ["Body", ["Fixes the #5 bug"], undefined],
      ["Body", ["Fixes #abc", "Fixes #"], undefined],
      ["Body", ["Fixes #7", "Fixed o/r#7"], "Body\n\nCloses #7"],
      ["Body\n\n", ["prefix fixes #9"], "Body\n\nCloses #9"],
      ["Say `Fixes #4`", ["Fixes #4"], "Say `Fixes #4`\n\nCloses #4"],
      ["```\nFixes #4\n```", ["Fixes #4"], "```\nFixes #4\n```\n\nCloses #4"],
      ["Body", ["Use `Fixes #4` here"], undefined],
      ["Body", ["````\n```\nFixes #4\n```\n````"], undefined],
      ["Body", ["~~~\nFixes #4\n~~~\nFixes #5"], "Body\n\nCloses #5"],
    ];
    for (const [body, messages, want] of cases) {
      const got = bodyClosingCommitIssues(body, messages, "o/r");
      expect(Option.getOrUndefined(got), `body ${JSON.stringify(body)}`).toBe(want);
    }
  });

  // Not in the Rust suite: pins the places where JavaScript's string built-ins differ from
  // Rust's, which the port reimplements.
  it("followsRustStringSemantics", () => {
    // U+0085 is whitespace to Rust and not to JavaScript; U+FEFF is the reverse.
    expect(Option.getOrUndefined(bodyClosingCommitIssues("", ["Fixes\u0085#1"], "o/r"))).toBe(
      "Closes #1",
    );
    expect(Option.isNone(bodyClosingCommitIssues("", ["Fixes\uFEFF#1"], "o/r"))).toBe(true);
    // CRLF line endings close a fence like LF ones.
    expect(
      Option.getOrUndefined(
        bodyClosingCommitIssues("", ["```\r\nFixes #1\r\n```\r\nFixes #2"], "o/r"),
      ),
    ).toBe("Closes #2");
    // Refs sort as `BTreeSet<String>` does: by code point, so `#10` before `#9`.
    expect(Option.getOrUndefined(bodyClosingCommitIssues("", ["Fixes #9 fixes #10"], "o/r"))).toBe(
      "Closes #10\nCloses #9",
    );
    // Case folds ASCII only: `İ` is not `i`.
    expect(Option.getOrUndefined(bodyClosingCommitIssues("", ["Fixes İ/r#1"], "i/r"))).toBe(
      "Closes İ/r#1",
    );
  });
});
