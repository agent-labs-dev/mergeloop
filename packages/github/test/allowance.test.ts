// What GitHub says is left of an installation's allowance: read from the answers to its own token,
// per pool, and the floor a caller asks for.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Tokens } from "../src/auth/Tokens.ts";
import { catchFailure, type GitHubError, GitHubFloored, isFloored } from "../src/errors.ts";
import { AllowanceFloor, forget, reading } from "../src/http/Allowance.ts";
import { Api } from "../src/http/Api.ts";
import { appLayer } from "./support/app.ts";
import { answeredBy, type Call, INSTALLATION_TOKEN, type Scripted } from "./support/fake.ts";

/** Rate-limit header lines for `pool`: `remaining` of `limit`, reset at `reset` seconds. */
const said = (pool: string, remaining: number, limit = 5000, reset = 3_600): string =>
  `x-ratelimit-resource: ${pool}\r\nx-ratelimit-remaining: ${remaining}\r\nx-ratelimit-limit: ${limit}\r\nx-ratelimit-reset: ${reset}\r\n`;

const GRAPHQL_OK = '{"data":{"viewer":{"login":"x"}}}';

/** The installation `id`'s `Api` over `answer`, with a token it has already. */
const apiOf = (id: number, answer: (call: Call) => Scripted) => {
  forget(id);
  const fake = answeredBy(answer);
  const layer = Api.layer.pipe(
    Layer.provide(Tokens.layerFixed(id, INSTALLATION_TOKEN)),
    Layer.provide(fake.http),
  );
  return { ...fake, layer };
};

const rest = Api.use((api) => api.request("GET", "/repos/o/r"));
const graphql = Api.use((api) => api.graphql("viewer", "query { viewer { login } }", {}));

describe("what GitHub says is left of an installation's allowance", () => {
  it.effect("is kept from the answers to its token, each pool its own", () =>
    Effect.gen(function* () {
      const fake = apiOf(101, (call) =>
        call.path === "/graphql"
          ? [200, said("graphql", 4_000), GRAPHQL_OK]
          : [200, said("core", 3_000), "{}"],
      );
      yield* rest.pipe(Effect.provide(fake.layer));
      expect(reading(101, "core", 0)).toEqual({ remaining: 3_000, limit: 5_000, reset: 3_600_000 });
      expect(reading(101, "graphql", 0)).toBeUndefined();
      yield* graphql.pipe(Effect.provide(fake.layer));
      expect(reading(101, "graphql", 0)).toEqual({
        remaining: 4_000,
        limit: 5_000,
        reset: 3_600_000,
      });
      expect(reading(101, "core", 0)?.remaining).toBe(3_000);
      // Another installation's reading is its own.
      expect(reading(102, "core", 0)).toBeUndefined();
    }),
  );

  it.effect("is not taken from the App's own answers, minting the installation's token", () =>
    Effect.gen(function* () {
      forget(1);
      const fake = answeredBy((call) =>
        call.path === "/app/installations/1/access_tokens"
          ? [201, said("core", 10), '{"token":"ghs_1"}']
          : [200, "", "{}"],
      );
      const layer = Api.layer.pipe(
        Layer.provide(Tokens.layerMemory(1).pipe(Layer.provide(appLayer(fake.http)))),
        Layer.provide(fake.http),
      );
      yield* rest.pipe(Effect.provide(layer));
      expect(fake.calls.map((c) => c.path)).toEqual([
        "/app/installations/1/access_tokens",
        "/repos/o/r",
      ]);
      expect(reading(1, "core", 0)).toBeUndefined();
    }),
  );

  it.effect("is taken from the answer to a request sent again with a fresh token", () =>
    Effect.gen(function* () {
      forget(1);
      const fake = answeredBy((call) => {
        if (call.path === "/app/installations/1/access_tokens")
          return [201, "", `{"token":"ghs_${call.token === "" ? 0 : 1}x"}`];
        return call.token.startsWith("ghs_") &&
          fake.calls.filter((c) => c.path === "/repos/o/r").length === 1
          ? [401, "", '{"message":"Bad credentials"}']
          : [200, said("core", 2_000), "{}"];
      });
      const layer = Api.layer.pipe(
        Layer.provide(Tokens.layerMemory(1).pipe(Layer.provide(appLayer(fake.http)))),
        Layer.provide(fake.http),
      );
      yield* rest.pipe(Effect.provide(layer));
      expect(fake.calls.filter((c) => c.path === "/repos/o/r")).toHaveLength(2);
      expect(reading(1, "core", 0)?.remaining).toBe(2_000);
    }),
  );

  it.effect("is not taken from a hop off GitHub's host, which no longer carried the token", () =>
    Effect.gen(function* () {
      const fake = apiOf(103, (call) =>
        call.url.startsWith("https://api.github.com")
          ? [302, "location: https://blobs.example.com/log\r\n", ""]
          : [200, said("core", 10), "{}"],
      );
      yield* rest.pipe(Effect.provide(fake.layer));
      expect(fake.calls.map((c) => c.url)).toEqual([
        "https://api.github.com/repos/o/r",
        "https://blobs.example.com/log",
      ]);
      expect(reading(103, "core", 0)).toBeUndefined();
    }),
  );

  it.effect("is none where the headers are missing, partial, of another pool, or not numbers", () =>
    Effect.gen(function* () {
      for (const lines of [
        "",
        "x-ratelimit-resource: core\r\nx-ratelimit-remaining: 10\r\n",
        said("search", 10),
        said("core", 10).replace("remaining: 10", "remaining: ten"),
        said("core", 10).replace("limit: 5000", "limit: -1"),
        said("core", 10).replace("reset: 3600", "reset: 1.5"),
      ]) {
        const fake = apiOf(104, () => [200, lines, "{}"]);
        yield* rest.pipe(Effect.provide(fake.layer));
        expect(reading(104, "core", 0), lines).toBeUndefined();
      }
    }),
  );
});

describe("the floor a caller asks for", () => {
  /** A request of `pool` after `remaining` of 5000 was said of it, floored. */
  const saidThen = (id: number, pool: "core" | "graphql", remaining: number, reset = 3_600) =>
    Effect.gen(function* () {
      const fake = apiOf(id, (call) =>
        call.path === "/graphql"
          ? [200, pool === "graphql" ? said("graphql", remaining, 5000, reset) : "", GRAPHQL_OK]
          : [200, pool === "core" ? said("core", remaining, 5000, reset) : "", "{}"],
      );
      const call: Effect.Effect<unknown, GitHubError, Api> = pool === "core" ? rest : graphql;
      yield* call.pipe(Effect.provide(fake.layer));
      const sent = fake.calls.length;
      const exit = yield* Effect.exit(
        call.pipe(Effect.provideService(AllowanceFloor, true), Effect.provide(fake.layer)),
      );
      return { exit, sent: fake.calls.length - sent };
    });

  for (const pool of ["core", "graphql"] as const)
    it.effect(
      `refuses a ${pool} request under a quarter of its pool, unsent; at a quarter or above, sends it`,
      () =>
        Effect.gen(function* () {
          for (const [remaining, refused] of [
            [1_251, false],
            [1_250, false],
            [1_249, true],
          ] as const) {
            const { exit, sent } = yield* saidThen(110, pool, remaining);
            expect([exit._tag, sent], `${remaining}`).toEqual(
              refused ? ["Failure", 0] : ["Success", 1],
            );
            if (refused && exit._tag === "Failure") {
              const e = exit.cause.reasons[0];
              const error = e?._tag === "Fail" ? e.error : undefined;
              expect(isFloored(error)).toBe(true);
              expect(error).toMatchObject({
                pool,
                remaining: 1_249,
                limit: 5_000,
                reset: 3_600_000,
              });
            }
          }
        }),
    );

  it.effect("judges a request by its own pool alone", () =>
    Effect.gen(function* () {
      // REST low: a REST request refused, a GraphQL one sent; and the reverse.
      const fake = apiOf(111, (call) =>
        call.path === "/graphql"
          ? [200, said("graphql", 4_000), GRAPHQL_OK]
          : [200, said("core", 10), "{}"],
      );
      yield* rest.pipe(Effect.provide(fake.layer));
      yield* graphql.pipe(Effect.provide(fake.layer));
      const floored = <A, E, R>(e: Effect.Effect<A, E, R>) =>
        Effect.exit(
          e.pipe(Effect.provideService(AllowanceFloor, true), Effect.provide(fake.layer)),
        );
      expect((yield* floored(rest))._tag).toBe("Failure");
      expect((yield* floored(graphql))._tag).toBe("Success");
      const reverse = apiOf(112, (call) =>
        call.path === "/graphql"
          ? [200, said("graphql", 10), GRAPHQL_OK]
          : [200, said("core", 4_000), "{}"],
      );
      yield* rest.pipe(Effect.provide(reverse.layer));
      yield* graphql.pipe(Effect.provide(reverse.layer));
      const floored2 = <A, E, R>(e: Effect.Effect<A, E, R>) =>
        Effect.exit(
          e.pipe(Effect.provideService(AllowanceFloor, true), Effect.provide(reverse.layer)),
        );
      expect((yield* floored2(rest))._tag).toBe("Success");
      expect((yield* floored2(graphql))._tag).toBe("Failure");
    }),
  );

  it.effect("lets a request through with no reading, one past its reset, or not asked for", () =>
    Effect.gen(function* () {
      // No reading: the first answer of a pool.
      const none = apiOf(113, () => [200, "", "{}"]);
      expect(
        (yield* Effect.exit(
          rest.pipe(Effect.provideService(AllowanceFloor, true), Effect.provide(none.layer)),
        ))._tag,
      ).toBe("Success");
      // Past its reset: none.
      expect((yield* saidThen(114, "core", 10, 0)).exit._tag).toBe("Success");
      // Not asked for: the queue's, the take's.
      const low = apiOf(115, () => [200, said("core", 10), "{}"]);
      yield* rest.pipe(Effect.provide(low.layer));
      expect((yield* Effect.exit(rest.pipe(Effect.provide(low.layer))))._tag).toBe("Success");
    }),
  );

  it.effect(
    "two clients of one installation, as two repos' objects: the second stops on the first's reading, sending nothing",
    () =>
      Effect.gen(function* () {
        const first = apiOf(120, () => [200, said("core", 10), "{}"]);
        yield* rest.pipe(Effect.provide(first.layer));
        // A second client of the same installation, its own HTTP and token.
        const second = answeredBy(() => [200, "", "{}"]);
        const layer = Api.layer.pipe(
          Layer.provide(Tokens.layerFixed(120, INSTALLATION_TOKEN)),
          Layer.provide(second.http),
        );
        const exit = yield* Effect.exit(
          rest.pipe(Effect.provideService(AllowanceFloor, true), Effect.provide(layer)),
        );
        expect([exit._tag, second.calls.length]).toEqual(["Failure", 0]);
        // What a new isolate holds: nothing; its first request goes, and its answer reads.
        forget(120);
        yield* rest.pipe(Effect.provideService(AllowanceFloor, true), Effect.provide(layer));
        expect(second.calls.length).toBe(1);
      }),
  );

  it.effect("is passed on by a handler of a call's own failure, never folded into an answer", () =>
    Effect.gen(function* () {
      const e = new GitHubFloored({ pool: "core", remaining: 1, limit: 5_000, reset: 1 });
      const handled = yield* Effect.flip(
        Effect.fail(e).pipe(catchFailure(() => Effect.succeed("folded"))),
      );
      expect(handled).toBe(e);
    }),
  );

  it("is neither the call's budget nor GitHub's limit", () => {
    const e = new GitHubFloored({ pool: "core", remaining: 1, limit: 5_000, reset: 1 });
    expect(isFloored(e)).toBe(true);
    expect(e._tag).toBe("GitHubFailed");
  });
});
