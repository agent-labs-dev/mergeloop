// The one rule the Publisher and the JobBox fetch by: each ref named at its commit, the layer below's
// branch at `baseSha`, and a layer's upstream to be found below it.
import { describe, expect, it } from "vitest";
import { Pins } from "../src/index.ts";

const [H, O, U, B] = ["a", "b", "c", "d"].map((c) => c.repeat(40)) as [
  string,
  string,
  string,
  string,
];

describe("what a fetch must find", () => {
  it("for a PR: its head and what it goes onto, and no layer below", () => {
    expect(
      Pins.pinsOf({
        head: H,
        onto: O,
        upstream: null,
        baseSha: null,
        refs: { head: "refs/heads/pr", onto: "refs/heads/main", upstream: null },
      }),
    ).toEqual({
      at: [
        ["refs/heads/pr", H],
        ["refs/heads/main", O],
      ],
      below: null,
    });
  });

  it("for a layer: the layer below's branch at baseSha, its upstream below it", () => {
    expect(
      Pins.pinsOf({
        head: H,
        onto: O,
        upstream: U,
        baseSha: B,
        refs: { head: "h", onto: "o", upstream: "u" },
      }),
    ).toEqual({
      at: [
        ["h", H],
        ["o", O],
        ["u", B],
      ],
      below: { upstream: U, baseSha: B },
    });
  });

  it("refuses a ref without its commit, a commit without its ref, and an upstream unpinned", () => {
    const refs = { head: "h", onto: "o", upstream: null };
    for (const f of [
      { head: H, onto: null, upstream: null, baseSha: null, refs },
      { head: H, onto: O, upstream: null, baseSha: null, refs: { ...refs, onto: null } },
      { head: H, onto: O, upstream: U, baseSha: null, refs: { ...refs, upstream: "u" } },
      { head: H, onto: O, upstream: null, baseSha: B, refs: { ...refs, upstream: "u" } },
      { head: H, onto: O, upstream: U, baseSha: B, refs },
    ])
      expect(() => Pins.pinsOf(f), JSON.stringify(f)).toThrow();
  });
});
