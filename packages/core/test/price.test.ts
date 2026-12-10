import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Price from "../src/price.ts";
import * as Provider from "../src/provider.ts";

describe("price", () => {
  it("everyOfferedModelHasAPrice", () => {
    for (const provider of Provider.SUPPORTED) {
      for (const model of Provider.models(provider)) {
        expect(
          Option.isSome(Price.of(model.id)),
          `${model.id} has no price: add it to PRICES in packages/core/src/price.ts`,
        ).toBe(true);
      }
    }
  });

  it("eachKindOfTokenCostsItsOwnRate", () => {
    // A real Claude Code run on Haiku 5.5, whose CLI said it cost $0.00360255.
    const usage: Price.Usage = {
      input: 1184,
      cacheRead: 62225,
      cacheWrite: 0,
      cacheWriteLong: 14067,
      output: 97,
    };
    const cost = Option.getOrThrow(Price.costUsd(usage, "claude-haiku-5-5"));
    expect(Math.abs(cost - 0.00360255)).toBeLessThan(1e-12);
  });

  it("aModelWithoutAPriceIsUnpricedNotFree", () => {
    expect(Price.costUsd(Price.EMPTY_USAGE, "some/openrouter-model")).toEqual(Option.none());
    expect(Price.costUsd(Price.EMPTY_USAGE, "claude-haiku-5-5")).toEqual(Option.some(0));
  });

  // Not in the Rust suite: pins the cost to the bit against what the Rust computes, for every
  // model, and for counts past 2^53, which Rust's `u64 as f64` rounds as a `number` does.
  it("costsWhatTheRustCostsToTheBit", () => {
    const usage: Price.Usage = {
      input: 1184,
      cacheRead: 62225,
      cacheWrite: 0,
      cacheWriteLong: 14067,
      output: 97,
    };
    const want: ReadonlyArray<[string, number]> = [
      ["claude-opus-5-5", 0.131657],
      ["claude-fable-5-1", 0.31358625],
      ["claude-sonnet-5-5", 0.0658285],
      ["claude-haiku-5-5", 0.0036025500000000004],
      ["gpt-6.1-sol", 0.0798955],
      ["gpt-6-astra", 0.43059000000000003],
      ["gpt-6.1-terra", 0.03994775],
      ["gpt-6-luna", 0.0043059],
    ];
    for (const [model, usd] of want) {
      expect(Price.costUsd(usage, model), model).toEqual(Option.some(usd));
    }
    const big: Price.Usage = {
      // 2^53 + 1 and u64::MAX: neither is a double, and both round as Rust's `as f64` does.
      input: Number(9007199254740993n),
      cacheRead: 3,
      cacheWrite: 1,
      cacheWriteLong: 7,
      output: Number(18446744073709551615n),
    };
    expect(Price.costUsd(big, "claude-opus-5-5")).toEqual(Option.some(368970910271210.0));
  });
});
