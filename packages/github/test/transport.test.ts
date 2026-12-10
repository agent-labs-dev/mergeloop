// The tests of `crates/github/src/app.rs` that exercise the transport, and the rate-limit,
// retry and status-mapping cases the seam's contracts name.
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientError } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { revokeToken, Tokens } from "../src/auth/Tokens.ts";
import { Api, graphqlBody } from "../src/http/Api.ts";
import { countRequests } from "../src/http/RequestCount.ts";
import { nextLink, retryAfter } from "../src/http/rateLimit.ts";
import { type Call, INSTALLATION_TOKEN, type Scripted, scripted } from "./support/fake.ts";

/** The installation's `Api` against scripted responses, and the request lines it sent. */
const api = (responses: ReadonlyArray<Scripted>) => {
  const { http, calls } = scripted(responses);
  const layer = Api.layer.pipe(
    Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
    Layer.provide(http),
  );
  return { layer, calls, lines: () => calls.map((c: Call) => `${c.method} ${c.path}`) };
};

const run = <A, E>(
  responses: ReadonlyArray<Scripted>,
  f: (api: Api["Service"]) => Effect.Effect<A, E>,
) => {
  const fake = api(responses);
  return {
    ...fake,
    effect: Effect.provide(Api.use(f), fake.layer),
  };
};

const at = (secs: number) => DateTime.makeUnsafe(secs * 1000);

describe("transport", () => {
  it("transientFailuresAreRetriedAndOthersAreNot", () => {
    const backoff = 2000;
    const none = {};
    const wait = (status: number, h: { readonly [k: string]: string }, body: string) => {
      const r = retryAfter(status, h, body, backoff, 1000);
      return r === undefined ? undefined : r.kind === "backoff" ? r.waitMs / 1000 : r.waitSecs;
    };
    expect(retryAfter(502, none, "", backoff, 1000)).toEqual({ kind: "backoff", waitMs: backoff });
    expect(wait(502, none, "")).toBe(2);
    expect(wait(404, none, "")).toBeUndefined();
    expect(wait(422, none, "")).toBeUndefined();
    // A permission error is not a rate limit.
    expect(wait(403, none, "Resource not accessible by integration")).toBeUndefined();
    const exhausted = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1030" };
    expect(wait(403, exhausted, "")).toBe(30);
    const told = { "retry-after": "5" };
    expect(wait(429, told, "")).toBe(5);
    expect(wait(403, told, "")).toBe(5);
    const secondary = "You have exceeded a secondary rate limit.";
    expect(wait(403, none, secondary)).toBe(60);
    const graphql =
      '{"errors":[{"type":"RATE_LIMIT","message":"API rate limit already exceeded"}]}';
    expect(wait(200, exhausted, graphql)).toBe(30);
    const limited = '{"errors":[{"type":"RATE_LIMITED"}]}';
    expect(wait(200, none, limited)).toBe(60);
    // Any other GraphQL error is the query's own.
    const other = '{"errors":[{"type":"NOT_FOUND","message":"RATE_LIMIT"}]}';
    expect(wait(200, none, other)).toBeUndefined();
  });

  // The Rust waits for this one and sends again; here it fails at once, for the caller to wait.
  it.effect("aGraphqlRateLimitFailsAtOnce", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const { effect, calls } = run(
        [
          [
            200,
            "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 0\r\n",
            '{"errors":[{"type":"RATE_LIMIT"}]}',
          ],
        ],
        (a) => a.graphql("ok", "{ ok }", {}),
      );
      const e = yield* Effect.flip(effect);
      expect(e._tag).toBe("GitHubRateLimited");
      // A reset already past lifts in a second, as the Rust's `max(1)`.
      expect(e._tag === "GitHubRateLimited" && DateTime.toEpochMillis(e.until)).toBe(1_001_000);
      expect(calls.length).toBe(1);
    }),
  );

  // The Rust fails at once past its 10-minute wait; here a reset past a day says a day.
  it.effect("aRateLimitPastTheLongestWaitFailsAsRateLimited", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const { effect, calls } = run(
        [
          [
            200,
            "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 99999999999\r\n",
            '{"errors":[{"type":"RATE_LIMIT"}]}',
          ],
        ],
        (a) => a.graphql("ok", "{ ok }", {}),
      );
      const e = yield* Effect.flip(effect);
      expect(e).toMatchObject({ _tag: "GitHubRateLimited", until: at(1000 + 86_400) });
      expect(calls.length).toBe(1);
    }),
  );

  // Not in the Rust suite: each form of a rate limit raises at once, with when it lifts, and no
  // further request goes out, a REST call's as a GraphQL one's.
  it.effect("everyRateLimitFormFailsAtOnceWithItsReset", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const now = 1000;
      const cases: ReadonlyArray<readonly [Scripted, number]> = [
        [[403, "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1300\r\n", "{}"], 1300],
        [[429, "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1300\r\n", "{}"], 1300],
        [[403, "retry-after: 30\r\n", '{"message":"slow down"}'], now + 30],
        [[429, "retry-after: 7\r\n", ""], now + 7],
        [[429, "", ""], now + 60],
        [[403, "", '{"message":"You have exceeded a secondary rate limit."}'], now + 60],
        // `retry-after` wins over the reset.
        [
          [403, "retry-after: 5\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1300\r\n", ""],
          now + 5,
        ],
        [[200, "", '{"errors":[{"type":"RATE_LIMITED","message":"secondary"}]}'], now + 60],
      ];
      for (const [response, until] of cases) {
        // One response only: a second request would find none, and fail the test.
        const { effect, calls } = run([response], (a) => a.rest("GET", "/x"));
        const e = yield* Effect.flip(effect);
        expect(e, JSON.stringify(response)).toMatchObject({
          _tag: "GitHubRateLimited",
          until: at(until),
        });
        expect(calls.length).toBe(1);
      }
      // A 403 that says nothing of a rate limit is the call's own answer.
      const { effect } = run([[403, "x-ratelimit-remaining: 12\r\n", "{}"]], (a) =>
        a.rest("GET", "/x"),
      );
      expect((yield* Effect.flip(effect))._tag).toBe("GitHubFailed");
    }),
  );

  it("aQueryAsksForItsCostAndAMutationDoesNot", () => {
    const q = graphqlBody("query($a: Int!) { repository { id } }", {});
    expect(q).toEqual({
      query: "query($a: Int!) { rateLimit { cost remaining resetAt }  repository { id } }",
      variables: {},
    });
    const m = graphqlBody("mutation { updateRefs { id } }", {});
    expect(m).toEqual({ query: "mutation { updateRefs { id } }", variables: {} });
  });

  it.effect("aMissingOkQueryLetsOnlyNotFoundThrough", () =>
    Effect.gen(function* () {
      const { effect } = run(
        [
          [200, "", '{"data":{"repository":null},"errors":[{"type":"NOT_FOUND"}]}'],
          [200, "", '{"data":{"repository":null},"errors":[{"type":"FORBIDDEN"}]}'],
        ],
        (a) =>
          Effect.gen(function* () {
            expect(yield* a.graphqlMissingOk("q", "{ ok }", {})).toEqual({ repository: null });
            const e = yield* Effect.flip(a.graphqlMissingOk("q", "{ ok }", {}));
            expect(e._tag).toBe("GitHubFailed");
          }),
      );
      yield* effect;
    }),
  );

  // Not in the Rust suite: a query that names what is not there fails as not found.
  it.effect("aGraphqlNotFoundIsNotFound", () =>
    Effect.gen(function* () {
      const { effect } = run(
        [
          [
            200,
            "",
            '{"data":{"repository":{"pullRequest":null}},"errors":[{"type":"NOT_FOUND","message":"Could not resolve to a PullRequest with the number of 7."}]}',
          ],
        ],
        (a) => a.graphql("q", "{ ok }", {}),
      );
      expect((yield* Effect.flip(effect))._tag).toBe("GitHubNotFound");
    }),
  );

  it.effect("theCostIsTakenOutOfTheData", () =>
    Effect.gen(function* () {
      const { effect } = run(
        [[200, "", '{"data":{"rateLimit":{"cost":1,"remaining":4999,"resetAt":"x"},"ok":true}}']],
        (a) => a.graphql("ok", "{ ok }", {}),
      );
      expect(yield* effect).toEqual({ ok: true });
    }),
  );

  it.effect("a5xxIsSentAgain", () =>
    Effect.gen(function* () {
      const { effect, lines } = run(
        [
          [502, "", "bad gateway"],
          [200, "", '{"ok":true}'],
        ],
        (a) => a.rest("GET", "/x"),
      );
      const fiber = yield* Effect.forkChild(effect);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toEqual({ ok: true });
      expect(lines()).toEqual(["GET /x", "GET /x"]);
    }),
  );

  // Not in the Rust suite: 5 attempts, 1, 2, 4 and 8 seconds apart, then the 5xx is the answer.
  it.effect("a5xxIsSentFiveTimesThenFails", () =>
    Effect.gen(function* () {
      const { effect, calls } = run(
        Array.from({ length: 5 }, () => [503, "", "unavailable"] as Scripted),
        (a) => a.rest("GET", "/x"),
      );
      const fiber = yield* Effect.forkChild(effect);
      for (const [secs, sent] of [
        [0, 1],
        [1, 2],
        [2, 3],
        [4, 4],
        [8, 5],
      ] as const) {
        yield* TestClock.adjust(`${secs} seconds`);
        expect(calls.length).toBe(sent);
      }
      const e = yield* Effect.flip(Fiber.join(fiber));
      expect(e).toMatchObject({ _tag: "GitHubFailed" });
      expect(e._tag === "GitHubFailed" && e.reason).toContain("503");
      expect(calls.length).toBe(5);
    }),
  );

  // Not in the Rust suite: a network failure is retried as a 5xx is, then fails.
  it.effect("aNetworkFailureIsRetriedThenFails", () =>
    Effect.gen(function* () {
      let sent = 0;
      const refused = HttpClient.make((request) =>
        Effect.suspend(() => {
          sent++;
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, description: "refused" }),
            }),
          );
        }),
      );
      const layer = Api.layer.pipe(
        Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
        Layer.provide(Layer.succeed(HttpClient.HttpClient, refused)),
      );
      const fiber = yield* Effect.forkChild(
        Effect.provide(
          Api.use((a) => a.rest("GET", "/x")),
          layer,
        ),
      );
      yield* TestClock.adjust("15 seconds");
      const e = yield* Effect.flip(Fiber.join(fiber));
      expect(e).toMatchObject({ _tag: "GitHubFailed" });
      expect(sent).toBe(5);
    }),
  );

  it.effect("aClientErrorIsNotSentAgain", () =>
    Effect.gen(function* () {
      const { effect, calls } = run([[404, "", '{"message":"Not Found"}']], (a) =>
        a.request("GET", "/z"),
      );
      expect((yield* effect).status).toBe(404);
      expect(calls.length).toBe(1);
    }),
  );

  // Not in the Rust suite: what a call that needs a 2xx makes of another status.
  it.effect("aStatusMapsToItsError", () =>
    Effect.gen(function* () {
      for (const [status, tag] of [
        [404, "GitHubNotFound"],
        [403, "GitHubFailed"],
        [409, "GitHubFailed"],
        [422, "GitHubFailed"],
      ] as const) {
        const { effect } = run([[status, "", '{"message":"no"}']], (a) => a.rest("GET", "/z"));
        expect((yield* Effect.flip(effect))._tag, String(status)).toBe(tag);
      }
    }),
  );

  it("theNextPageIsInTheLinkHeader", () => {
    const link =
      '<https://api.github.com/x?cursor=b>; rel="next", <https://api.github.com/x?cursor=a>; rel="prev"';
    expect(nextLink(link)).toBe("https://api.github.com/x?cursor=b");
    expect(nextLink('<https://api.github.com/x>; rel="prev"')).toBeUndefined();
  });

  it.effect("aTokenRevokesItself", () =>
    Effect.gen(function* () {
      const { http, calls } = scripted([[204, "", ""]]);
      yield* revokeToken(Redacted.make("t")).pipe(Effect.provide(http));
      expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["DELETE /installation/token"]);
      expect(calls[0]?.token).toBe("t");
    }),
  );

  // Differs from the Rust on purpose: a 401 says the token no longer works, revoked before or
  // expired, which is what revoking it is for, so it succeeds; the Rust fails it.
  it.effect("aTokenGitHubNoLongerTakesIsRevoked", () =>
    Effect.gen(function* () {
      const { http, calls } = scripted([[401, "", '{"message":"Bad credentials"}']]);
      yield* revokeToken(Redacted.make("t")).pipe(Effect.provide(http));
      expect(calls.length).toBe(1);
    }),
  );

  it.effect("a revoke is sent again after a 5xx", () =>
    Effect.gen(function* () {
      const { http, calls } = scripted([
        [502, "", "{}"],
        [204, "", ""],
      ]);
      const fiber = yield* Effect.forkChild(
        Effect.exit(revokeToken(Redacted.make("t")).pipe(Effect.provide(http))),
      );
      for (let i = 0; i < 40; i++) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
        yield* TestClock.adjust("1 second");
      }
      expect((yield* Fiber.join(fiber))._tag).toBe("Success");
      expect(calls.length).toBe(2);
    }),
  );

  it.effect("aRefusedRevokeFails", () =>
    Effect.gen(function* () {
      const { http } = scripted([[403, "", '{"message":"Forbidden"}']]);
      const e = yield* Effect.flip(revokeToken(Redacted.make("t")).pipe(Effect.provide(http)));
      expect(e._tag).toBe("GitHubFailed");
    }),
  );

  // Not in the Rust suite: the headers GitHub gets, as `api_headers` and the client set them.
  it.effect("aRequestCarriesGithubsHeaders", () =>
    Effect.gen(function* () {
      const { effect, calls } = run([[200, "", "{}"]], (a) => a.rest("POST", "/y", { a: 1 }));
      yield* effect;
      expect(calls[0]?.headers).toMatchObject({
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "mergeloop/0.1.0",
        authorization: `Bearer ${INSTALLATION_TOKEN}`,
      });
      expect(JSON.parse(calls[0]?.body ?? "")).toEqual({ a: 1 });
    }),
  );

  // Not in the Rust suite: the request count, retries included.
  it.effect("everyAttemptCountsAsARequest", () =>
    Effect.gen(function* () {
      const { effect } = run(
        [
          [502, "", ""],
          [200, "", "{}"],
        ],
        (a) => a.rest("GET", "/x"),
      );
      const fiber = yield* Effect.forkChild(countRequests(effect));
      yield* TestClock.adjust("1 second");
      const [, n] = yield* Fiber.join(fiber);
      expect(n).toBe(2);
    }),
  );
});
