// The Worker's rate-limit bindings as Alchemy declares them at plan (`RateLimits.ts`): run against a
// host Worker that records what is bound to it, as Alchemy's plan binds them, with no call to
// Cloudflare. And running, a binding the Worker lacks is the limiter down, never a 500.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { WorkerEnvironment, WorkerTypeId } from "@alchemy.run/cloudflare/Workers/Worker";
import { Limiter, POLICIES, type Policy } from "@mergeloop/handlers";
import { Self } from "alchemy/Self";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { describe, expect, it } from "vitest";
import { BINDINGS, namespaceFrom, namespaceOf, rateLimits } from "../src/RateLimits.ts";

/** What `rateLimits(publicUrl)` binds to the Worker at plan. */
const planned = async (publicUrl: string) => {
  const bound: Array<{ readonly name: string; readonly data: unknown }> = [];
  const host = {
    Type: WorkerTypeId,
    LogicalId: "Api",
    bind: (name: string, data: unknown) => Effect.sync(() => void bound.push({ name, data })),
  };
  await Effect.runPromise(
    rateLimits(publicUrl).pipe(
      Effect.provide(Cloudflare.Workers.RateLimitBinding),
      Effect.provideService(WorkerEnvironment, {} as never),
      Effect.provideService(Self, host as never),
    ) as Effect.Effect<unknown>,
  );
  return bound;
};

describe("the Worker's rate-limit bindings", () => {
  it("declares one a policy, its allowance the policy's, its namespace the deployment's", async () => {
    const url = "https://mergeloop.example";
    const bound = await planned(url);
    const expected = await Promise.all(
      (["writes", "polls", "v1", "app", "lookups", "signIns"] as const).map(async (policy) => ({
        name: BINDINGS[policy],
        data: {
          bindings: [
            {
              type: "ratelimit",
              name: BINDINGS[policy],
              namespaceId: String(await Effect.runPromise(namespaceOf(url, policy))),
              simple: { limit: POLICIES[policy].limit, period: POLICIES[policy].periodSecs },
            },
          ],
        },
      })),
    );
    expect(bound).toEqual(expected);
    // Six namespaces, each its own.
    const ids = expected.map((e) => e.data.bindings[0]?.namespaceId);
    expect(new Set(ids).size).toBe(6);
  });

  it("gives two deployments other namespaces: two hosts, two paths of one", async () => {
    const ids = async (url: string) =>
      (await planned(url)).map(
        (b) => (b.data as { bindings: Array<{ namespaceId: string }> }).bindings[0]?.namespaceId,
      );
    const a = await ids("https://example.com/a");
    const b = await ids("https://example.com/b");
    const c = await ids("https://staging.example.com");
    for (const x of a) {
      expect(b).not.toContain(x);
      expect(c).not.toContain(x);
    }
    // A positive integer, as Cloudflare takes one.
    for (const x of [...a, ...b, ...c]) expect(Number(x)).toBeGreaterThan(0);
    // The same deployment, the same ids, whatever trails its path.
    expect(await ids("https://example.com/a/")).toEqual(a);
  });

  it("running, a binding the Worker lacks is the limiter down, never a 500", async () => {
    const was = (globalThis as Record<string, unknown>).__ALCHEMY_RUNTIME__;
    (globalThis as Record<string, unknown>).__ALCHEMY_RUNTIME__ = true;
    try {
      const r = await Effect.runPromise(
        Effect.gen(function* () {
          const limiter = yield* Effect.provide(
            Limiter,
            yield* rateLimits("https://mergeloop.example").pipe(
              Effect.provide(Cloudflare.Workers.RateLimitBinding),
              Effect.provideService(WorkerEnvironment, {} as never),
            ),
          );
          return yield* Effect.result(limiter.take("writes", "k"));
        }) as Effect.Effect<Result.Result<boolean, { readonly _tag: string }>>,
      );
      expect(Result.isFailure(r) && r.failure._tag).toBe("LimiterDown");
    } finally {
      (globalThis as Record<string, unknown>).__ALCHEMY_RUNTIME__ = was;
    }
  });

  it("gives two hosts on one path other namespaces, and every id a positive integer", async () => {
    for (const policy of Object.keys(BINDINGS) as Array<Policy>) {
      const a = await Effect.runPromise(namespaceOf("https://a.example.com", policy));
      const b = await Effect.runPromise(namespaceOf("https://b.example.com", policy));
      expect([policy, a === b]).toEqual([policy, false]);
    }
    // The least digest and the most: 1 and 2^28, never 0.
    expect(namespaceFrom(new Uint8Array(32))).toBe(1);
    expect(namespaceFrom(new Uint8Array(32).fill(255))).toBe(2 ** 28);
  });
});
