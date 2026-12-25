import { expect, it } from "vitest";
import { messagesUsage } from "../src/meter.ts";

it("prices additional writes without a TTL split at the long rate", () => {
  const usage = messagesUsage(
    "long",
    {
      cache_creation_input_tokens: 30,
      cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 },
    },
    [{ cache_creation_input_tokens: 60, output_tokens: 1 }],
  );
  // Twenty writes are known short. The thirty newly reported writes have no TTL split,
  // so they must take the same conservative long rate as an entirely unsplit usage.
  expect(usage).toEqual({
    input: 0,
    cacheRead: 0,
    cacheWrite: 20,
    cacheWriteLong: 40,
    output: 1,
  });
});

it("prices them at the short rate where the request asked only for the short TTL", () => {
  expect(
    messagesUsage(
      "short",
      { cache_creation_input_tokens: 30, cache_creation: { ephemeral_5m_input_tokens: 20 } },
      [{ cache_creation_input_tokens: 60, output_tokens: 1 }],
    ),
  ).toEqual({ input: 0, cacheRead: 0, cacheWrite: 60, cacheWriteLong: 0, output: 1 });
});

it("keeps a write the stream names as long at the long rate, whatever the request asked", () => {
  for (const writes of ["none", "short", "long"] as const)
    expect(
      messagesUsage(
        writes,
        { cache_creation_input_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 10 } },
        [{ output_tokens: 1 }],
      ).cacheWriteLong,
    ).toBe(10);
});

it("counts every write a split names, even past the total the stream gave", () => {
  expect(
    messagesUsage(
      "short",
      {
        cache_creation_input_tokens: 5,
        cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 10 },
      },
      [{ output_tokens: 1 }],
    ),
  ).toEqual({ input: 0, cacheRead: 0, cacheWrite: 20, cacheWriteLong: 10, output: 1 });
});

it("prices a write no TTL names at the long rate where the request asked for none", () => {
  expect(
    messagesUsage("none", { cache_creation_input_tokens: 30 }, [{ output_tokens: 1 }]),
  ).toEqual({
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWriteLong: 30,
    output: 1,
  });
});
