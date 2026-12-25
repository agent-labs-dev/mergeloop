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

// One request priced as the proxy sees it: past a model's long-context threshold, at the
// vendor's long-context prices. Sources and the date checked are in `src/price.ts`.
describe("the long-context tiers", () => {
  it("each model's tier is its own, and none is had by a model priced the same at any length", () => {
    const tiers: Record<string, readonly [number, number, number]> = {
      "claude-haiku-5-5": [100_000, 0.5, 2.5],
      "gpt-6.1-sol": [272_000, 4.0, 15.0],
      "gpt-6-astra": [272_000, 20.0, 75.0],
      "gpt-6.1-terra": [272_000, 2.0, 7.5],
      "gpt-6-luna": [272_000, 0.2, 0.75],
    };
    for (const [model, [threshold, input, output]] of Object.entries(tiers)) {
      const tier = Option.getOrThrow(Price.longContextOf(model));
      expect([tier.threshold, tier.price.input, tier.price.output], model).toEqual([
        threshold,
        input,
        output,
      ]);
      // A tier only for a model with a short price, and dearer than it in every rate.
      const short = Option.getOrThrow(Price.of(model));
      for (const k of Object.keys(short) as Array<keyof typeof short>) {
        expect(tier.price[k], `${model} ${k}`).toBeGreaterThan(short[k]);
      }
    }
    for (const model of ["claude-opus-5-5", "claude-sonnet-5-5", "nope"]) {
      expect(Price.longContextOf(model), model).toEqual(Option.none());
    }
  });
});

describe("price of one request", () => {
  const usage = (prompt: number, output = 1000): Price.Usage => ({
    input: prompt,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWriteLong: 0,
    output,
  });

  it("aPromptOverTheThresholdPaysTheLongContextPrices", () => {
    // Anthropic: Haiku 5.5, prompts over 100,000 tokens.
    expect(Price.requestPrice("claude-haiku-5-5", 100_000)).toEqual(Price.of("claude-haiku-5-5"));
    expect(Price.requestPrice("claude-haiku-5-5", 100_001)).toEqual(
      Option.some({
        input: 0.5,
        cacheRead: 0.05,
        cacheWrite: 0.625,
        cacheWriteLong: 1.0,
        output: 2.5,
      }),
    );
    // OpenAI: over 272K input tokens, read as 272,000.
    const long: ReadonlyArray<[string, Price.Price]> = [
      [
        "gpt-6.1-sol",
        { input: 4.0, cacheRead: 0.2, cacheWrite: 5.0, cacheWriteLong: 10.0, output: 15.0 },
      ],
      [
        "gpt-6-astra",
        { input: 20.0, cacheRead: 2.0, cacheWrite: 25.0, cacheWriteLong: 50.0, output: 75.0 },
      ],
      [
        "gpt-6.1-terra",
        { input: 2.0, cacheRead: 0.1, cacheWrite: 2.5, cacheWriteLong: 5.0, output: 7.5 },
      ],
      [
        "gpt-6-luna",
        { input: 0.2, cacheRead: 0.02, cacheWrite: 0.25, cacheWriteLong: 0.5, output: 0.75 },
      ],
    ];
    for (const [model, price] of long) {
      expect(Price.requestPrice(model, 272_000), model).toEqual(Price.of(model));
      expect(Price.requestPrice(model, 272_001), model).toEqual(Option.some(price));
    }
  });

  it("aModelWithoutALongContextTierPaysItsOwnPricesAtAnyLength", () => {
    // Anthropic bills the full context of these at standard prices.
    for (const model of ["claude-opus-5-5", "claude-fable-5-1", "claude-sonnet-5-5"]) {
      expect(Price.requestPrice(model, 900_000), model).toEqual(Price.of(model));
    }
    expect(Price.requestPrice("some/openrouter-model", 10)).toEqual(Option.none());
  });

  it("thePromptCountsCacheReadsAndWrites", () => {
    // 50,001 of the prompt in the cache: still over 100,000, so the whole request pays long.
    const u: Price.Usage = {
      input: 25_000,
      cacheRead: 50_001,
      cacheWrite: 15_000,
      cacheWriteLong: 10_000,
      output: 0,
    };
    expect(Price.promptTokens(u)).toBe(100_001);
    const cost = Option.getOrThrow(Price.requestCostUsd(u, "claude-haiku-5-5"));
    const want =
      (25_000 * 0.5) / 1e6 + (50_001 * 0.05) / 1e6 + (15_000 * 0.625) / 1e6 + (10_000 * 1.0) / 1e6;
    expect(cost).toBe(want);
  });

  it("aShortRequestCostsWhatTheRunPriceSays", () => {
    for (const model of ["claude-haiku-5-5", "gpt-6.1-sol", "claude-opus-5-5"]) {
      expect(Price.requestCostUsd(usage(1000), model), model).toEqual(
        Price.costUsd(usage(1000), model),
      );
    }
    expect(Price.requestCostUsd(usage(1000), "some/openrouter-model")).toEqual(Option.none());
  });

  it("aLongRequestCostsTheLongPricesOnEveryKindOfToken", () => {
    const cost = Option.getOrThrow(Price.requestCostUsd(usage(300_000, 2000), "gpt-6-astra"));
    expect(cost).toBe((300_000 * 20.0) / 1e6 + (2000 * 75.0) / 1e6);
  });

  // Existing callers price a run's totals, as the CLIs report them: unchanged.
  it("theRunPriceIgnoresTheLongContextTier", () => {
    expect(Price.costUsd(usage(5_000_000, 2000), "gpt-6-astra")).toEqual(
      Option.some((5_000_000 * 10.0) / 1e6 + (2000 * 50.0) / 1e6),
    );
  });
});
