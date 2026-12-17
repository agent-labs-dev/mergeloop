// A job's metered spend as it crosses from the runner to a requester: read strictly, its cost in
// dollars or none, and the refund rule.
import { describe, expect, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as Metered from "../src/metered.ts";

const summary = (over: Partial<Metered.Summary> = {}): Metered.Summary => ({
  unit: "usd",
  amount: 0.46,
  tokens: { input: 1200, cacheRead: 40_000, cacheWrite: 3000, cacheWriteLong: 0, output: 900 },
  model: "claude-opus-5-5",
  refusals: 0,
  responses: 12,
  cut: 0,
  ...over,
});

const reads = (input: unknown) => Exit.isSuccess(Metered.decode(input));

describe("a summary is read strictly", () => {
  it("one as the proxy gives it reads back unchanged", () => {
    const s = summary();
    const read = Metered.decode(JSON.parse(JSON.stringify(s)));
    expect(Exit.isSuccess(read) && read.value).toEqual(s);
  });

  it("a key it does not name is refused, not dropped", () => {
    expect(reads({ ...summary(), costUsd: 0 })).toBe(false);
    expect(reads({ ...summary(), tokens: { ...summary().tokens, reasoning: 1 } })).toBe(false);
  });

  it("every key is needed", () => {
    for (const key of Object.keys(summary())) {
      const { [key as keyof Metered.Summary]: _, ...rest } = summary();
      expect(reads(rest), key).toBe(false);
    }
    const { output: _, ...tokens } = summary().tokens;
    expect(reads({ ...summary(), tokens })).toBe(false);
  });

  it("counts are safe integers, not negative", () => {
    for (const bad of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, "1"]) {
      expect(reads({ ...summary(), cut: bad }), String(bad)).toBe(false);
      expect(reads({ ...summary(), tokens: { ...summary().tokens, input: bad } })).toBe(false);
    }
    expect(reads(summary({ cut: Number.MAX_SAFE_INTEGER }))).toBe(true);
  });

  it("the amount is finite and not negative", () => {
    for (const bad of [-0.01, Number.POSITIVE_INFINITY, Number.NaN])
      expect(reads({ ...summary(), amount: bad }), String(bad)).toBe(false);
    expect(reads(summary({ amount: 0 }))).toBe(true);
  });

  it("the model is named, within its bound in bytes of UTF-8", () => {
    expect(reads(summary({ model: "" }))).toBe(false);
    expect(reads(summary({ model: "m".repeat(Metered.MODEL_MAX) }))).toBe(true);
    expect(reads(summary({ model: "m".repeat(Metered.MODEL_MAX + 1) }))).toBe(false);
    // 86 characters of three bytes each: within 256 code units, past 256 bytes.
    expect(reads(summary({ model: "\u2603".repeat(86) }))).toBe(false);
    expect(reads(summary({ model: "\u2603".repeat(85) }))).toBe(true);
  });

  it("only the two units, or none", () => {
    expect(reads({ ...summary(), unit: "eur" })).toBe(false);
    expect(reads(summary({ unit: "tokens", amount: 5_000 }))).toBe(true);
  });

  it("no call admitted spent, answered and cut nothing: any of them with no unit is refused", () => {
    const none = summary({ unit: null, amount: 0, tokens: Metered.NO_TOKENS, responses: 0 });
    expect(reads(none)).toBe(true);
    expect(reads({ ...none, amount: 0.01 })).toBe(false);
    expect(reads({ ...none, tokens: { ...Metered.NO_TOKENS, output: 1 } })).toBe(false);
    expect(reads({ ...none, responses: 1 })).toBe(false);
    expect(reads({ ...none, cut: 1 })).toBe(false);
    // A provider's refusal before any call was admitted: no credential left.
    expect(reads({ ...none, refusals: 1 })).toBe(true);
  });

  it("a token amount is whole; a dollar amount need not be", () => {
    expect(reads(summary({ unit: "tokens", amount: 0.5 }))).toBe(false);
    expect(reads(summary({ unit: "tokens", amount: 2 ** 53 }))).toBe(false);
    expect(reads(summary({ unit: "tokens", amount: 21_000 }))).toBe(true);
    expect(reads(summary({ unit: "usd", amount: 0.5 }))).toBe(true);
  });
});

describe("the cost in dollars", () => {
  it("is the amount when it is counted in dollars", () => {
    expect(Metered.costUsd(summary({ amount: 1.25 }))).toBe(1.25);
  });

  it("is none for an unpriced model or a ChatGPT plan, however many tokens", () => {
    expect(Metered.costUsd(summary({ unit: "tokens", amount: 4_000_000 }))).toBeNull();
  });

  it("is $0 for a job that made no call", () => {
    expect(Metered.costUsd(summary({ unit: null, amount: 0, tokens: Metered.NO_TOKENS }))).toBe(0);
  });
});

describe("the refund rule", () => {
  it("refused at least once and never answered: unavailable", () => {
    expect(Metered.unavailable({ refusals: 1, responses: 0 })).toBe(true);
  });

  it("answered once, or never refused: not", () => {
    expect(Metered.unavailable({ refusals: 3, responses: 1 })).toBe(false);
    expect(Metered.unavailable({ refusals: 0, responses: 0 })).toBe(false);
  });
});
