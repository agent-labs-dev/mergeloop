import { describe, expect, it } from "@effect/vitest";
import * as Handed from "../src/handed.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("an answer containing only Unicode whitespace", () => {
  // U+0085 is whitespace to the Rust, as `String::trim` reads it; a BOM is not, so an answer that
  // holds one is not empty (`handed.rust.jsonl` pins each code point from the Rust).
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
  it("takes a BOM and U+0085 as an answer, as the Rust's job writes it", () => {
    expect(
      Handed.check(
        { type: "question" },
        {
          "result.json": bytes('{"outcome":{"type":"done"},"events":[]}'),
          "answer.md": bytes("\ufeff\u0085\n"),
        },
      )._tag,
    ).toBe("Accepted");
  });
});
