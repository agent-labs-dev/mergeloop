import { describe, expect, it } from "@effect/vitest";
import * as Handed from "../src/handed.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("an answer containing only Unicode whitespace", () => {
  // U+0085 is whitespace to the Rust, as `String::trim` reads it; a BOM is not
  // (`handed.rust.jsonl` pins each code point from the Rust), and counts as nothing here on purpose.
  for (const answer of ["\u0085", " \n\u0085\t"]) {
    it(`refuses ${JSON.stringify(answer)} as empty`, () => {
      expect(
        Handed.check(
          { type: "question" },
          {
            "result.json": bytes('{"outcome":{"type":"done"},"events":[]}'),
            "answer.md": bytes(answer),
          },
        ),
      ).toEqual({ _tag: "Invalid", reason: "answer.md is empty" });
    });
  }
  it("refuses a BOM among whitespace too: this check's own bound, where the Rust's job writes it", () => {
    expect(
      Handed.check(
        { type: "question" },
        {
          "result.json": bytes('{"outcome":{"type":"done"},"events":[]}'),
          "answer.md": bytes("\ufeff\u0085\n"),
        },
      ),
    ).toEqual({ _tag: "Invalid", reason: "answer.md is empty" });
  });
});
