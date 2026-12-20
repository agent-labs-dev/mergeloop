// A person's login as GitHub makes them, the rule every caller that names a person shares.
import { describe, expect, it } from "vitest";
import { isLogin } from "../src/http/paths.ts";

describe("a person's login", () => {
  it("is letters and digits, single hyphens or underscores between, 39 at most", () => {
    for (const login of [
      "a",
      "ann",
      "a-b",
      "A1-b2",
      "ann_corp",
      "a_b",
      "a-b_c",
      "x".repeat(39),
      // A digit first, or after a joiner.
      "1ann",
      "a-1",
      "a_1",
    ])
      expect(isLogin(login), login).toBe(true);
  });

  it("is none of a bot's, a path, a space, an edge or doubled joiner, or anything else", () => {
    for (const login of [
      "",
      "a b",
      "ann\u202e",
      "\u0430nn",
      "-ann",
      "ann-",
      "_ann",
      "ann_",
      "a--b",
      "a__b",
      "a-_b",
      // Two joiners in a row, of either kind.
      "a_-b",
      "a--1",
      "x".repeat(40),
      "bot[bot]",
      "../x",
      "a/b",
      "a.b",
    ])
      expect(isLogin(login), login).toBe(false);
  });
});
