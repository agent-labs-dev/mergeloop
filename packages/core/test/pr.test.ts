import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { mergeRequested, PrNumber } from "../src/pr.ts";

describe("pr", () => {
  it("aMergeRequestIsStateThreeThingsAllHolding", () => {
    expect(mergeRequested(true, true, true)).toBe(true);
    // Not told to merge: no label, or no place in the lane.
    expect(mergeRequested(true, false, true)).toBe(false);
    expect(mergeRequested(true, true, false)).toBe(false);
    // Closed, or merged: never.
    expect(mergeRequested(false, true, true)).toBe(false);
    expect(mergeRequested(false, false, false)).toBe(false);
  });

  // Not in the Rust suite: a `u64` as JSON is a bare number; JavaScript keeps it exact only up
  // to 2^53 − 1, so larger ones are refused rather than rounded.
  it("decodesAPrNumberAsANonNegativeSafeInteger", () => {
    const decode = Schema.decodeUnknownSync(PrNumber);
    expect(decode(0)).toBe(0);
    expect(decode(4371)).toBe(4371);
    expect(decode(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => decode(-1)).toThrow();
    expect(() => decode(1.5)).toThrow();
    expect(() => decode(2 ** 53)).toThrow();
    expect(() => decode("7")).toThrow();
  });
});
