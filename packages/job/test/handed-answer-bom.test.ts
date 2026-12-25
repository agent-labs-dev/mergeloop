import { describe, expect, it } from "@effect/vitest";
import * as Handed from "../src/handed.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("the answer's explicit BOM emptiness bound", () => {
  for (const answer of ["\ufeff", " \n\ufeff\t", "\ufeff\u0085\n"]) {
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
});
