// What a model's tokens cost, from the vendors' list prices, so every run is priced the same way
// whichever CLI ran it.
//
// Prices are USD per million tokens at the short-context, standard tier. A request over a model's
// long-context threshold (OpenAI: 272K input; Claude Haiku 5.5: 100K prompt) bills higher, but the
// CLIs report a run's totals, not each request's, so a run with such requests costs at least what
// this says.
//
// Sources, checked 2026-11-07:
// - Anthropic: <https://platform.claude.com/docs/en/about-claude/pricing>
// - OpenAI: <https://developers.openai.com/api/docs/pricing> (Standard), and
//   <https://developers.openai.com/api/docs/guides/prompt-caching> for which write rate applies.
//
// When a vendor changes a price, or `models` in `provider.ts` gains a model, update `PRICES` and
// the date above. A test fails while an offered model has no price.
//
// Ported from `crates/core/src/price.rs`. Every amount is a JavaScript `number`, an IEEE 754
// double like Rust's `f64`, and `costUsd` does the same operations in the same order, so it gives
// the Rust result to the bit. Token counts are `number` too: Rust converts each `u64` to `f64`
// before it multiplies, rounding to nearest-even, which is what a count above 2^53 already is
// once it is a `number`.
import * as Option from "effect/Option";

/** One model's list prices, USD per million tokens. */
export interface Price {
  readonly input: number;
  /** A cache hit. */
  readonly cacheRead: number;
  /** A write to the short cache: Anthropic's 5-minute, OpenAI's 30-minute (its default). */
  readonly cacheWrite: number;
  /** A write to the long cache: Anthropic's 1-hour, which Claude Code uses; OpenAI's 12-hour. */
  readonly cacheWriteLong: number;
  /** Output, reasoning and thinking included: both vendors bill those as output. */
  readonly output: number;
}

const p = (
  input: number,
  cacheRead: number,
  cacheWrite: number,
  cacheWriteLong: number,
  output: number,
): Price => ({ input, cacheRead, cacheWrite, cacheWriteLong, output });

const PRICES: ReadonlyArray<readonly [string, Price]> = [
  ["claude-opus-5-5", p(4.0, 0.2, 5.0, 8.0, 20.0)],
  ["claude-fable-5-1", p(10.0, 0.25, 12.5, 20.0, 50.0)],
  ["claude-sonnet-5-5", p(2.0, 0.1, 2.5, 4.0, 10.0)],
  ["claude-haiku-5-5", p(0.1, 0.01, 0.125, 0.2, 0.5)],
  ["gpt-6.1-sol", p(2.0, 0.1, 2.5, 5.0, 10.0)],
  ["gpt-6-astra", p(10.0, 1.0, 12.5, 25.0, 50.0)],
  ["gpt-6.1-terra", p(1.0, 0.05, 1.25, 2.5, 5.0)],
  ["gpt-6-luna", p(0.1, 0.01, 0.125, 0.25, 0.5)],
];

/** The model's price. `None` for a model we have no price for, such as one OpenRouter serves. */
export const of = (model: string): Option.Option<Price> =>
  Option.fromNullishOr(PRICES.find(([m]) => m === model)?.[1]);

/** The tokens a run used on one model, each kind counted once. Non-negative integers. */
export interface Usage {
  /** Input that neither hit nor wrote the cache. */
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWriteLong: number;
  readonly output: number;
}

/** Rust's `Usage::default()`: no tokens. */
export const EMPTY_USAGE: Usage = {
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWriteLong: 0,
  output: 0,
};

/** What the tokens cost on `model`, or `None` when it has no price: never $0. */
export const costUsd = (usage: Usage, model: string): Option.Option<number> =>
  Option.map(of(model), (price) => {
    const usd = (tokens: number, perMillion: number) => (tokens * perMillion) / 1e6;
    return (
      usd(usage.input, price.input) +
      usd(usage.cacheRead, price.cacheRead) +
      usd(usage.cacheWrite, price.cacheWrite) +
      usd(usage.cacheWriteLong, price.cacheWriteLong) +
      usd(usage.output, price.output)
    );
  });
