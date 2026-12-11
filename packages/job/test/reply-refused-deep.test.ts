import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Reply from "../src/reply.ts";

describe("parseReview preserves a refused object's boundary even when it is deep", () => {
  const deep = `${"[".repeat(10_000)}0${"]".repeat(10_000)}`;
  const example = '"example":{"summary":"An embedded example","findings":[]}';
  const review =
    '"summary":"The actual review","findings":[{"title":"A real bug","confidence":80,"lean":"change","finding":"Needs a fix"}]';
  const noParse = Result.fail({ _tag: "Failed", message: "the agent's review does not parse" });

  for (const [name, invalid] of [
    ["an overflowing number", '"bad":1e500'],
    ["a lone surrogate", '"bad":"\\ud800"'],
  ]) {
    it(`does not replace the actual review with its example after ${name} and deep nesting`, () => {
      const text = `{${review},${invalid},"deep":${deep},${example}}`;
      expect(Reply.parseReview({ _tag: "Resolved" }, text)).toEqual(noParse);
    });

    it(`nor with ${name} after the deep nesting`, () => {
      const text = `{${review},"deep":${deep},${invalid},${example}}`;
      expect(Reply.parseReview({ _tag: "Resolved" }, text)).toEqual(noParse);
    });
  }

  it("nor when deep nesting is all that is wrong with it", () => {
    const text = `{${review},"deep":${deep},${example}}`;
    expect(Reply.parseReview({ _tag: "Resolved" }, text)).toEqual(noParse);
  });

  it("nor when the deep nesting is prose's braces around it", () => {
    const text = `${"{".repeat(200)} {${review},${example}} ${"}".repeat(200)}`;
    expect(Reply.parseReview({ _tag: "Resolved" }, text)).toEqual(noParse);
  });
});
