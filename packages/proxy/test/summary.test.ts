// What the job's record says of its spend once its calls have ended (`summaryOf`): the amount in
// the job's unit, the settled calls' tokens by kind, the grant's model, and the calls refused,
// answered and cut. It is what the job's result carries, so every summary reads back strictly.
import { Metered, type Price } from "@mergeloop/core";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "vitest";
import { type Access, CAPS, type Memory, memoryRecord, summaryOf } from "../src/job.ts";

const T0 = 1_000_000;
const access = (over: Partial<Access> = {}): Access => ({
  token: "job-token",
  running: true,
  deadline: T0 + 60 * 60_000,
  provider: "anthropic",
  model: "claude-opus-5-5",
  ...over,
});
const usage = (over: Partial<Price.Usage> = {}): Price.Usage => ({
  input: 1000,
  cacheRead: 20_000,
  cacheWrite: 500,
  cacheWriteLong: 100,
  output: 300,
  ...over,
});

const admitted = async (
  record: ReturnType<typeof memoryRecord>["record"],
  unit: Metered.Unit,
  amount: number,
  now = T0,
) => {
  const a = await record.admit("generation", unit, amount, now);
  if (a._tag !== "Admitted") throw new Error(`not admitted: ${a._tag}`);
  return a.id;
};

const summary = (m: Memory): Metered.Summary => {
  const s = summaryOf(m);
  if (s === undefined) throw new Error("no summary");
  return s;
};

/** The summary, as a requester reads it from the result. */
const carried = (s: Metered.Summary): Metered.Summary => {
  const read = Metered.decode(JSON.parse(JSON.stringify(s)));
  if (!Exit.isSuccess(read)) throw new Error("a summary that does not read back");
  return read.value;
};

describe("a job's spend, as its result carries it", () => {
  it("settled calls: their amounts summed, their tokens summed by kind", async () => {
    const { record, memory } = memoryRecord(access());
    const a = await admitted(record, "usd", 2);
    const b = await admitted(record, "usd", 2);
    await record.settle(a, 0.25, usage());
    await record.settle(b, 0.5, usage({ input: 7, output: 11, cacheWriteLong: 0 }));
    await record.answered("model-response");
    await record.answered("model-response");
    expect(carried(summary(memory))).toEqual({
      unit: "usd",
      amount: 0.75,
      tokens: {
        input: 1007,
        cacheRead: 40_000,
        cacheWrite: 1000,
        cacheWriteLong: 100,
        output: 311,
      },
      model: "claude-opus-5-5",
      refusals: 0,
      responses: 2,
      cut: 0,
    });
  });

  it("unlike the Rust, which kept a run's cost alone, the tokens are kept by kind", async () => {
    const { record, memory } = memoryRecord(access());
    await record.settle(await admitted(record, "usd", 1), 0.1, usage());
    expect(Object.keys(summary(memory).tokens).sort()).toEqual(
      ["cacheRead", "cacheWrite", "cacheWriteLong", "input", "output"].sort(),
    );
  });

  it("a cut call spends what it reserved, adds no tokens, and is counted", async () => {
    const { record, memory } = memoryRecord(access());
    const a = await admitted(record, "usd", 3);
    await record.cut(a);
    const s = carried(summary(memory));
    expect(s.amount).toBe(3);
    expect(s.tokens).toEqual(Metered.NO_TOKENS);
    expect(s.cut).toBe(1);
  });

  it("a call whose lease passed is cut when the next is admitted, and counted", async () => {
    const { record, memory } = memoryRecord(access());
    await admitted(record, "usd", 1);
    await admitted(record, "usd", 1, T0 + CAPS.callMs);
    expect(summary(memory).cut).toBe(1);
    expect(summary(memory).amount).toBe(1);
  });

  it("a call settled at nothing is neither cut nor any tokens", async () => {
    const { record, memory } = memoryRecord(access());
    await record.settle(await admitted(record, "usd", 1), 0);
    expect(carried(summary(memory))).toMatchObject({
      amount: 0,
      tokens: Metered.NO_TOKENS,
      cut: 0,
    });
  });

  it("an end asked twice counts once: a settle after a cut, a cut after a settle", async () => {
    const { record, memory } = memoryRecord(access());
    const a = await admitted(record, "usd", 2);
    await record.cut(a);
    await record.settle(a, 0.1, usage());
    const b = await admitted(record, "usd", 2);
    await record.settle(b, 0.1, usage());
    await record.cut(b);
    await record.settle(b, 0.1, usage());
    const s = summary(memory);
    expect(s.cut).toBe(1);
    expect(s.amount).toBe(2.1);
    expect(s.tokens).toEqual(usage());
  });

  it("an unpriced model or a ChatGPT plan: weighted tokens, with no cost in dollars", async () => {
    const { record, memory } = memoryRecord(
      access({ provider: "openrouter", model: "moonshotai/kimi-k3" }),
    );
    await record.settle(await admitted(record, "tokens", 50_000), 4_200, usage());
    const s = carried(summary(memory));
    expect(s).toMatchObject({ unit: "tokens", amount: 4_200, model: "moonshotai/kimi-k3" });
    expect(Metered.costUsd(s)).toBeNull();
  });

  it("a job that made no call: no unit, nothing spent, $0", () => {
    const { memory } = memoryRecord(access());
    const s = carried(summary(memory));
    expect(s).toMatchObject({ unit: null, amount: 0, tokens: Metered.NO_TOKENS, cut: 0 });
    expect(Metered.costUsd(s)).toBe(0);
  });

  it("a call refused at admission names no unit: nothing was sent", async () => {
    const { record, memory } = memoryRecord(access(), { ...CAPS, usd: 1 });
    expect((await record.admit("generation", "usd", 5, T0))._tag).toBe("Capped");
    expect(summary(memory).unit).toBeNull();
  });

  it("refusals and model responses as the refund rule reads them", async () => {
    const { record, memory } = memoryRecord(access());
    await record.answered("refusal");
    await record.answered("refusal");
    await record.answered("other");
    const s = summary(memory);
    expect(s).toMatchObject({ refusals: 2, responses: 0 });
    expect(Metered.unavailable(s)).toBe(true);
  });

  it("a call in another unit than the job's is refused, never converted: dollars then tokens", async () => {
    const { record, memory } = memoryRecord(access({ provider: "openai", model: "gpt-6.1-sol" }));
    await record.settle(await admitted(record, "usd", 2), 0.5, usage());
    // The workspace moved to its ChatGPT plan mid-job: the next call is metered in tokens.
    expect(await record.admit("generation", "tokens", 200_000, T0 + 1)).toEqual({
      _tag: "Capped",
      cap: "unit",
    });
    const s = summary(memory);
    expect([s.unit, s.amount, Metered.costUsd(s)]).toEqual(["usd", 0.5, 0.5]);
    expect(memory.inFlight.size).toBe(0);
  });

  it("and tokens then dollars: real dollars never hide behind a null cost", async () => {
    const { record, memory } = memoryRecord(access({ provider: "openai", model: "gpt-6.1-sol" }));
    // Its first call settled at nothing (refused), but it fixed the job's unit as tokens.
    await record.settle(await admitted(record, "tokens", 200_000), 0);
    expect((await record.admit("generation", "usd", 5, T0 + 1))._tag).toBe("Capped");
    expect(summary(memory)).toMatchObject({ unit: "tokens", amount: 0 });
  });

  it("a record never granted a model has none to carry", () => {
    expect(summaryOf(memoryRecord(undefined).memory)).toBeUndefined();
  });

  it("the model is the grant's, whatever the job sent", async () => {
    const { memory } = memoryRecord(access({ model: "claude-fable-5-1" }));
    expect(summary(memory).model).toBe("claude-fable-5-1");
  });

  it("a summary is a copy: a later settle does not change one already read", async () => {
    const { record, memory } = memoryRecord(access());
    const before = summary(memory);
    await record.settle(await admitted(record, "usd", 1), 0.2, usage());
    expect(before.tokens).toEqual(Metered.NO_TOKENS);
  });
});
