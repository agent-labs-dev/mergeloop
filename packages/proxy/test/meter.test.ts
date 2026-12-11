// A request's reservation covers the dearest bill it can bring, and only the prices that can apply;
// its settle prices what the provider reported at that request's own tier.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Price } from "@mergeloop/core";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { checkBody } from "../src/check.ts";
import { apiOf, type Grant, type Provider } from "../src/grant.ts";
import { type Json, parse } from "../src/json.ts";
import {
  DEFAULT_OUTPUT,
  FRAMING,
  IMAGE_TOKENS,
  messagesUsage,
  OUTPUT_WEIGHT,
  PRICED,
  reserve,
  responsesUsage,
  settle,
  UNPRICED,
  unitOf,
} from "../src/meter.ts";
import type { Recorded, Shapes } from "../src/shape.ts";
import shapesJson from "../src/shapes.json" with { type: "json" };

const shapes = shapesJson as unknown as Shapes;
/** The last request of the recorded run `run`. */
const recorded = (run: string): Recorded => {
  const r = JSON.parse(readFileSync(join(dir, `${run}.json`), "utf8")) as {
    requests: Array<Recorded>;
  };
  return r.requests.findLast((q) => q.method === "POST") as Recorded;
};

const dir = join(new URL(".", import.meta.url).pathname, "..", "recordings");
const runs = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .map(
    (f) =>
      JSON.parse(readFileSync(join(dir, f), "utf8")) as {
        mode: Provider;
        model: string;
        requests: Array<Recorded>;
      },
  );

const key = { kind: "apiKey", key: Redacted.make("sk") } as const;
const plan = { kind: "chatgpt", accessToken: Redacted.make("t"), accountId: "a" } as const;
const grant = (
  provider: Provider,
  model: string,
  credential: Grant["credential"] = key,
): Grant => ({
  provider,
  model,
  credential,
});
const value = (body: string): Json => {
  const p = parse(new TextEncoder().encode(body));
  if ("error" in p) throw new Error(p.error.why);
  return p.value;
};
/** `v` with no `cache_control` at any depth. */
const without = (v: Json): Json =>
  Array.isArray(v)
    ? v.map((x) => without(x as Json))
    : v !== null && typeof v === "object"
      ? Object.fromEntries(
          Object.entries(v)
            .filter(([k]) => k !== "cache_control")
            .map(([k, x]) => [k, without(x as Json)]),
        )
      : v;
const usage = (u: Partial<Price.Usage>): Price.Usage => ({
  input: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWriteLong: 0,
  output: 0,
  ...u,
});

describe("the reservation", () => {
  it("covers the dearest bill any recorded request can bring, in its job's unit", () => {
    let checked = 0;
    for (const run of runs) {
      for (const credential of [key, plan] as const) {
        if (credential === plan && run.mode !== "openai") continue;
        const g = grant(run.mode, run.model, credential);
        for (const r of run.requests) {
          if (r.method !== "POST") continue;
          const api = apiOf(g.provider, g.model);
          const bytes = new TextEncoder().encode(r.body).length;
          const res = reserve(api, g, value(r.body), bytes);
          // Every input token at the dearest price this request can be billed, every output token.
          const worst = usage({
            input: res.writes === "none" ? res.inputTokens : 0,
            cacheWrite: res.writes === "short" ? res.inputTokens : 0,
            cacheWriteLong: res.writes === "long" ? res.inputTokens : 0,
            output: res.outputTokens,
          });
          expect(settle(g, worst)).toBeLessThanOrEqual(res.amount + 1e-12);
          // And no input or output fewer than the request's bytes and its own bound.
          expect(res.inputTokens).toBeGreaterThanOrEqual(bytes + FRAMING);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(50);
  });

  it("covers what the usage reader gives for the same request, however the stream names its writes", () => {
    let checked = 0;
    const kinds = new Set<string>();
    for (const run of runs) {
      const g = grant(run.mode, run.model);
      if (apiOf(g.provider, g.model) !== "messages") continue;
      for (const r of run.requests) {
        if (r.method !== "POST") continue;
        const body = value(r.body);
        const bytes = new TextEncoder().encode(r.body).length;
        // The request as recorded, and asking for no write, for the short TTL only, for the long.
        const plain = without(body);
        const asks: ReadonlyArray<Json> = [
          body,
          plain,
          { ...(plain as object), system: [{ type: "text", text: "s", cache_control: {} }] },
          {
            ...(plain as object),
            system: [{ type: "text", text: "s", cache_control: { ttl: "1h" } }],
          },
        ];
        for (const ask of asks) {
          const res = reserve("messages", g, ask, bytes);
          kinds.add(res.writes);
          const all = res.inputTokens;
          const half = Math.floor(all / 2);
          const ttl =
            res.writes === "long" ? "ephemeral_1h_input_tokens" : "ephemeral_5m_input_tokens";
          // Every input token written where a write was asked for: named by no TTL, by the
          // one asked for, half named, and named only in a later event.
          const streams: ReadonlyArray<readonly [Json, ...Array<Json>]> =
            res.writes === "none"
              ? [[{ input_tokens: all }, { output_tokens: res.outputTokens }]]
              : [
                  [{ cache_creation_input_tokens: all }, { output_tokens: res.outputTokens }],
                  [
                    { cache_creation_input_tokens: all, cache_creation: { [ttl]: all } },
                    { output_tokens: res.outputTokens },
                  ],
                  [
                    { cache_creation_input_tokens: all, cache_creation: { [ttl]: half } },
                    { output_tokens: res.outputTokens },
                  ],
                  [
                    { cache_creation_input_tokens: half, cache_creation: { [ttl]: half } },
                    { cache_creation_input_tokens: all, output_tokens: res.outputTokens },
                  ],
                  [
                    { input_tokens: half, cache_creation_input_tokens: all - half },
                    { output_tokens: res.outputTokens },
                  ],
                ];
          for (const [start, ...deltas] of streams) {
            const read = messagesUsage(res.writes, start, ...deltas);
            expect(
              read.input + read.cacheWrite + read.cacheWriteLong,
              "no token named is read as fewer",
            ).toBe(all);
            expect(settle(g, read)).toBeLessThanOrEqual(res.amount + 1e-12);
            checked++;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(50);
    expect([...kinds].sort()).toEqual(["long", "none", "short"]);
  });

  it("counts in dollars where the model is priced and billed per token, else in weighted tokens", () => {
    expect(unitOf(grant("anthropic", "claude-opus-5-5"))).toBe("usd");
    expect(unitOf(grant("openai", "gpt-6.1-sol"))).toBe("usd");
    expect(unitOf(grant("openai", "gpt-6.1-sol", plan))).toBe("tokens");
    expect(unitOf(grant("openrouter", "deepseek/deepseek-v4"))).toBe("tokens");
    // OpenRouter's Anthropic names are not mapped to Anthropic's prices: no source says they bill so.
    expect(unitOf(grant("openrouter", "anthropic/claude-opus-5-5"))).toBe("tokens");
    const res = reserve(
      "responses",
      grant("openrouter", "deepseek/deepseek-v4"),
      { model: "x" },
      1000,
    );
    expect(res.amount).toBe(1000 + FRAMING + OUTPUT_WEIGHT * DEFAULT_OUTPUT);
  });

  it("takes the request's own output bound, and Codex's none as the default", () => {
    const g = grant("anthropic", "claude-opus-5-5");
    expect(reserve("messages", g, { max_tokens: 128_000 }, 10).outputTokens).toBe(128_000);
    expect(reserve("messages", g, {}, 10).outputTokens).toBe(DEFAULT_OUTPUT);
    expect(
      reserve("responses", grant("openai", "gpt-6.1-sol"), { max_output_tokens: 500 }, 10)
        .outputTokens,
    ).toBe(500);
  });

  it("prices a cache write only where one can happen, and the long write where asked", () => {
    const g = grant("anthropic", "claude-opus-5-5");
    const plain = reserve("messages", g, { max_tokens: 1 }, 1000);
    const short = reserve(
      "messages",
      g,
      { max_tokens: 1, system: [{ type: "text", cache_control: { type: "ephemeral" } }] },
      1000,
    );
    const long = reserve(
      "messages",
      g,
      {
        max_tokens: 1,
        messages: [
          { content: [{ type: "text", cache_control: { type: "ephemeral", ttl: "1h" } }] },
        ],
      },
      1000,
    );
    expect([plain.writes, short.writes, long.writes]).toEqual(["none", "short", "long"]);
    // claude-opus-5-5: input $4, write $5, long write $8 per million.
    expect(plain.amount).toBeCloseTo((3000 * 4 + 20) / 1e6, 12);
    expect(short.amount).toBeCloseTo((3000 * 5 + 20) / 1e6, 12);
    expect(long.amount).toBeCloseTo((3000 * 8 + 20) / 1e6, 12);
    // OpenAI caches any prompt on its own and bills the write: always the write's price.
    expect(reserve("responses", grant("openai", "gpt-6.1-sol"), {}, 1000).writes).toBe("short");
  });

  it("applies the long-context tier to input and output only where the input can pass the threshold", () => {
    const g = grant("openai", "gpt-6-astra");
    const under = reserve("responses", g, { max_output_tokens: 1000 }, 272_000 - FRAMING);
    const over = reserve("responses", g, { max_output_tokens: 1000 }, 272_001 - FRAMING);
    expect([under.long, over.long]).toEqual([false, true]);
    // gpt-6-astra: write $12.50 → $25, output $50 → $75 per million, past 272,000.
    expect(under.amount).toBeCloseTo((272_000 * 12.5 + 1000 * 50) / 1e6, 9);
    expect(over.amount).toBeCloseTo((272_001 * 25 + 1000 * 75) / 1e6, 9);
    // A model priced the same at any length never pays a tier.
    expect(reserve("messages", grant("anthropic", "claude-opus-5-5"), {}, 900_000).long).toBe(
      false,
    );
  });

  it("counts an image at the most it can cost, whatever its bytes, at any depth", () => {
    const g = grant("anthropic", "claude-opus-5-5");
    const tiny = { type: "image", source: { type: "base64", data: "AAAA" } };
    const v = {
      max_tokens: 1,
      messages: [{ content: [{ type: "tool_result", content: [tiny, tiny] }] }],
    };
    expect(reserve("messages", g, v, 100).inputTokens).toBe(100 + FRAMING + 2 * (IMAGE_TOKENS - 4));
    const big = {
      type: "input_image",
      image_url: `data:image/png;base64,${"A".repeat(IMAGE_TOKENS * 2)}`,
    };
    expect(
      reserve("responses", grant("openai", "gpt-6.1-sol"), { input: [big] }, 100).inputTokens,
    ).toBe(100 + FRAMING);
  });

  it("counts a small image at the most an image can cost, a Responses one too", () => {
    const tiny = { type: "input_image", image_url: "data:image/png;base64,AA", detail: "high" };
    expect(
      reserve("responses", grant("openai", "gpt-6.1-sol"), { input: [tiny, tiny] }, 100)
        .inputTokens,
    ).toBe(100 + FRAMING + 2 * (IMAGE_TOKENS - tiny.image_url.length));
  });

  it("fits nine Opus review seats under a $50 exposure, seven Fable ones, and prices a 1 MiB Codex turn", () => {
    const seat = reserve(
      "messages",
      grant("anthropic", "claude-opus-5-5"),
      { max_tokens: 128_000, system: [{ type: "text", cache_control: { type: "ephemeral" } }] },
      300_000,
    );
    expect(9 * seat.amount).toBeLessThan(50);
    const fable = reserve(
      "messages",
      grant("anthropic", "claude-fable-5-1"),
      { max_tokens: 64_000, system: [{ type: "text", cache_control: { type: "ephemeral" } }] },
      300_000,
    );
    // Claude Code asks Fable for 64,000 output tokens: at $50 a million, seven 300 KB seats fit,
    // and the eighth and ninth wait for one to settle.
    expect(7 * fable.amount).toBeLessThan(50);
    expect(9 * fable.amount).toBeGreaterThan(50);
    const turn = reserve("responses", grant("openai", "gpt-6-astra"), {}, 1024 * 1024);
    expect(turn.amount).toBeGreaterThan(21);
    expect(turn.amount).toBeLessThan(32);
  });
});

describe("the fields that change a bill", () => {
  /** Every key name a recorded request carries, wherever it is. */
  const keys = (): Set<string> => {
    const out = new Set<string>();
    const walk = (s: Json) => {
      if (s === null || typeof s !== "object" || Array.isArray(s)) return;
      const o = s as Record<string, Json>;
      const fields = [o.object, ...Object.values((o.typed ?? {}) as Record<string, Json>)];
      for (const f of fields)
        if (f !== undefined && f !== null && typeof f === "object" && !Array.isArray(f))
          for (const [k, v] of Object.entries(f)) {
            out.add(k);
            walk(v);
          }
      if (o.array !== undefined) walk(o.array);
    };
    for (const route of Object.values(shapes))
      if (route.body !== undefined) walk(route.body as Json);
    return out;
  };

  it("are each named, with how the reservation covers them; every other field is named as not", () => {
    const unnamed = [...keys()].filter((k) => !Object.hasOwn(PRICED, k) && !UNPRICED.has(k));
    expect(unnamed).toEqual([]);
    for (const k of Object.keys(PRICED)) expect([k, UNPRICED.has(k)]).toEqual([k, false]);
  });

  it("take only the values recorded, where a value is a choice the bill turns on", () => {
    // An image's detail: `original` keeps an image whole, at up to five times the tokens.
    const viewed = recorded("codex-openrouter-other-viewed");
    const body = JSON.parse(viewed.body.replace('"detail":"high"', '"detail":"original"')) as Json;
    expect(viewed.body).toContain('"detail":"high"');
    expect(checkBody(body, shapes["POST /openai/v1/responses"] as Shapes[string])?.why).toBe(
      'the value "original" never seen here',
    );
  });
});

describe("the settle", () => {
  it("prices what the provider reported at that request's own tier", () => {
    const g = grant("anthropic", "claude-haiku-5-5");
    // claude-haiku-5-5 bills a prompt over 100,000 tokens at its long prices: input $0.10 → $0.50.
    expect(settle(g, usage({ input: 100_000, output: 10 }))).toBeCloseTo(
      (100_000 * 0.1 + 10 * 0.5) / 1e6,
      12,
    );
    expect(settle(g, usage({ input: 100_001, output: 10 }))).toBeCloseTo(
      (100_001 * 0.5 + 10 * 2.5) / 1e6,
      12,
    );
    expect(
      settle(
        grant("openai", "gpt-6.1-sol", plan),
        usage({ input: 10, cacheRead: 100, cacheWrite: 1, output: 2 }),
      ),
    ).toBe(21); // input 10 + cache write 1 + 5 × output 2: the note's weights, cache reads free
  });

  it("reads a Messages stream's usage: the start's input, the final delta's output and counts", () => {
    const start = {
      input_tokens: 10,
      cache_read_input_tokens: 400,
      cache_creation_input_tokens: 30,
      cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
      output_tokens: 1,
    };
    expect(messagesUsage("long", start, { output_tokens: 77 })).toEqual(
      usage({ input: 10, cacheRead: 400, cacheWrite: 10, cacheWriteLong: 20, output: 77 }),
    );
    // A write the API does not split, on a request that asked for the long TTL: the long one.
    expect(
      messagesUsage(
        "long",
        { input_tokens: 1, cache_creation_input_tokens: 30 },
        { output_tokens: 2 },
      ),
    ).toEqual(usage({ input: 1, cacheWriteLong: 30, output: 2 }));
    // Counts are cumulative: a later, higher one is read, and a later zero lowers nothing.
    expect(messagesUsage("long", start, { input_tokens: 12, output_tokens: 3 }).input).toBe(12);
    expect(messagesUsage("long", start, { input_tokens: 0, output_tokens: 3 }).input).toBe(10);
    expect(
      messagesUsage("long", start, { cache_creation_input_tokens: 0, output_tokens: 3 })
        .cacheWriteLong,
    ).toBe(20);
    // Several deltas: the last, highest count.
    expect(
      messagesUsage("long", start, { output_tokens: 1 }, { output_tokens: 50_000 }).output,
    ).toBe(50_000);
    // Only the short writes split out: the rest, on such a request, are the long ones.
    expect(
      messagesUsage(
        "long",
        {
          input_tokens: 1,
          cache_creation_input_tokens: 30,
          cache_creation: { ephemeral_5m_input_tokens: 20 },
        },
        { output_tokens: 1 },
      ),
    ).toEqual(usage({ input: 1, cacheWrite: 20, cacheWriteLong: 10, output: 1 }));
  });

  it("reads a Responses answer's usage: cached input apart, reasoning in the output", () => {
    expect(
      responsesUsage({
        input_tokens: 5200,
        input_tokens_details: { cached_tokens: 4000 },
        output_tokens: 60,
        output_tokens_details: { reasoning_tokens: 20 },
      }),
    ).toEqual(usage({ cacheWrite: 1200, cacheRead: 4000, output: 60 }));
    expect(
      responsesUsage({ input_tokens: 100, cache_write_input_tokens: 30, output_tokens: 1 }),
    ).toEqual(usage({ input: 70, cacheWrite: 30, output: 1 }));
    expect(responsesUsage(null)).toEqual(usage({}));
    // More cached than in all: never a negative count.
    expect(
      responsesUsage({
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 50 },
        output_tokens: 1,
      }),
    ).toEqual(usage({ cacheRead: 10, output: 1 }));
    // Writes named as none: the uncached input is plain input.
    expect(
      responsesUsage({
        input_tokens: 100,
        input_tokens_details: { cached_tokens: 20, cache_write_tokens: 0 },
        output_tokens: 1,
      }),
    ).toEqual(usage({ input: 80, cacheRead: 20, output: 1 }));
  });

  it("reads the usage the safe way where the provider's fields are unconfirmed (live checks)", () => {
    // Which field names OpenAI's writes: until a live check says, an answer that names none has
    // all its uncached input priced as written, the dearer reading.
    expect(responsesUsage({ input_tokens: 100, output_tokens: 1 })).toEqual(
      usage({ cacheWrite: 100, output: 1 }),
    );
  });
});
