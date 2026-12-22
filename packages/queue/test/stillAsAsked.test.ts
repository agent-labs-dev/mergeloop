// What a job beside the lane checks before it moves anything, as the Rust's `fixable` and
// `reshaped`: each case one way a unit stops being queued as it was asked.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import type { PullRequest } from "@mergeloop/github";
import { GettingReady } from "@mergeloop/queue";
import * as Option from "effect/Option";

const n = (x: number) => x as PrNumber;

/** Layer `x` of stack 10 on `main`, as GitHub reads it: open, labeled, on the layer below. */
const layer = (x: number, over: Partial<PullRequest.PullRequest> = {}) =>
  ({
    number: n(x),
    state: "OPEN",
    isCrossRepository: false,
    headRefName: `pr-${x}`,
    baseRefName: x === 1 ? "main" : `pr-${x - 1}`,
    stack: Option.some({ number: n(10), baseRefName: "main" }),
    labels: ["mergeloop"],
    ...over,
  }) as PullRequest.PullRequest;

const stack = { number: n(10), stacked: true, layers: [{ number: n(1) }, { number: n(2) }] };
const asked = (now: ReadonlyArray<PullRequest.PullRequest | undefined>, layers = [n(1), n(2)]) =>
  GettingReady.stillAsAsked(stack, now, "main", "mergeloop", layers);

describe("a stack beside the lane still queued as asked", () => {
  it("is, as it was asked", () => {
    expect(asked([layer(1), layer(2)])).toBe(true);
  });

  const not: ReadonlyArray<readonly [string, ReadonlyArray<PullRequest.PullRequest | undefined>]> =
    [
      ["a layer closed", [layer(1), layer(2, { state: "CLOSED" })]],
      ["a layer from a fork", [layer(1), layer(2, { isCrossRepository: true })]],
      ["a layer unlabeled", [layer(1, { labels: [] }), layer(2)]],
      [
        "a layer of another stack",
        [layer(1), layer(2, { stack: Option.some({ number: n(11), baseRefName: "main" }) })],
      ],
      ["a layer out of the stack", [layer(1), layer(2, { stack: Option.none() })]],
      [
        "the stack into another trunk",
        [layer(1), layer(2, { stack: Option.some({ number: n(10), baseRefName: "release" }) })],
      ],
      ["the bottom retargeted", [layer(1, { baseRefName: "release" }), layer(2)]],
      ["a layer above on another branch", [layer(1), layer(2, { baseRefName: "main" })]],
      ["a layer GitHub no longer has", [layer(1), undefined]],
      ["a layer of another PR", [layer(1), layer(3, { baseRefName: "pr-1" })]],
      ["fewer layers read", [layer(1)]],
    ];
  for (const [what, now] of not)
    it(`is not: ${what}`, () => {
      expect(asked(now)).toBe(false);
    });

  it("is not: reshaped, or its stack not read", () => {
    expect(asked([layer(1), layer(2)], [n(1), n(2), n(3)])).toBe(false);
    expect(
      GettingReady.stillAsAsked(stack, [layer(1), layer(2)], "main", "mergeloop", undefined),
    ).toBe(false);
  });
});

describe("a PR beside the lane still queued as asked", () => {
  const one = { number: n(1), stacked: false, layers: [{ number: n(1) }] };
  const pr = (over: Partial<PullRequest.PullRequest> = {}) =>
    layer(1, { stack: Option.none(), ...over });
  it("is, as it was asked, with no stack read", () => {
    expect(GettingReady.stillAsAsked(one, [pr()], "main", "mergeloop", undefined)).toBe(true);
  });
  it("is not once a layer of a stack", () => {
    const stacked = pr({ stack: Option.some({ number: n(9), baseRefName: "main" }) });
    expect(GettingReady.stillAsAsked(one, [stacked], "main", "mergeloop", undefined)).toBe(false);
  });
});
