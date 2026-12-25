// A sign-in's trade of its code with GitHub, which spends the App's OAuth allowance every sign-in
// and every token refresh of the deployment shares: one trade a sign-in this server started, and
// a network address's sign-ins bounded per minute.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import { Auth } from "../src/Auth.ts";
import { APP_LIMITER_DOWN } from "../src/appBudget.ts";
import { LOGIN_FLOW } from "../src/constants.ts";
import { refused } from "../src/errors.ts";
import { refusalReply } from "../src/http.ts";
import { Limiter, LimiterDown, POLICIES } from "../src/Limiter.ts";
import { SIGN_INS_LIMITED } from "../src/signIn.ts";
import { github, params, queryParam, redirectOf, T0, withCookies, world } from "./support.ts";

const isTrade = (c: { readonly path: string }) => c.path === "/login/oauth/access_token";

/** A sign-in started, and its callback as GitHub sends the browser back, from `address`. */
const signIn = (address?: string) =>
  Effect.gen(function* () {
    const auth = yield* Auth;
    const toGithub = redirectOf(yield* auth.login(params("")));
    const headers = {
      ...withCookies(...toGithub.cookies),
      ...(address === undefined ? {} : { "cf-connecting-ip": address }),
    };
    const query = params(`code=gh&state=${queryParam(toGithub.location, "state")}`);
    return { back: yield* auth.loginCallback(headers, query), headers, query };
  });

describe("a sign-in's trade with GitHub", () => {
  it.effect("once a sign-in: its callback sent again trades nothing", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const first = yield* signIn("203.0.113.7");
        expect(redirectOf(first.back).location).toBe("/");
        for (let i = 0; i < 3; i++) {
          const again = redirectOf(yield* auth.loginCallback(first.headers, first.query));
          expect(again.location.startsWith("/?error=")).toBe(true);
        }
        expect(w.calls.filter(isTrade).length).toBe(1);
      }),
    );
  });

  it.effect("a state this server did not start trades nothing, however the cookie matches", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        for (const state of ["forged", `${T0 + 600_000}~abc~0123456789abcdef0123456789abcdef`]) {
          const back = redirectOf(
            yield* auth.loginCallback(
              withCookies(`mp_oauth=${state}.verifier`),
              params(`code=gh&state=${state}`),
            ),
          );
          expect(back.location.startsWith("/?error=")).toBe(true);
        }
        expect(w.calls.filter(isTrade).length).toBe(0);
      }),
    );
  });

  it.effect("a sign-in past its ten minutes trades nothing", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const toGithub = redirectOf(yield* auth.login(params("")));
        yield* TestClock.adjust(LOGIN_FLOW);
        const back = redirectOf(
          yield* auth.loginCallback(
            withCookies(...toGithub.cookies),
            params(`code=gh&state=${queryParam(toGithub.location, "state")}`),
          ),
        );
        expect(back.location.startsWith("/?error=")).toBe(true);
        expect(w.calls.filter(isTrade).length).toBe(0);
      }),
    );
  });

  it.effect("an address's sign-ins a minute, bounded; another address's are its own", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        for (let i = 0; i < POLICIES.signIns.limit; i++) {
          const { back } = yield* signIn("203.0.113.7");
          expect(redirectOf(back).location).toBe("/");
        }
        const { back } = yield* signIn("203.0.113.7");
        expect(back).toEqual({
          _tag: "Text",
          status: 429,
          body: SIGN_INS_LIMITED,
          headers: { "retry-after": String(POLICIES.signIns.periodSecs) },
        });
        expect(w.calls.filter(isTrade).length).toBe(POLICIES.signIns.limit);
        const other = yield* signIn("198.51.100.4");
        expect(redirectOf(other.back).location).toBe("/");
      }),
    );
  });
});

describe("one network, one count", () => {
  it.effect(
    "an IPv6 network's addresses are one caller: its eleventh sign-in a minute waits",
    () => {
      const w = world({ github });
      return w.run(
        Effect.gen(function* () {
          for (let i = 1; i <= POLICIES.signIns.limit; i++) {
            const { back } = yield* signIn(`2001:db8:abcd:1234::${i.toString(16)}`);
            expect(redirectOf(back).location).toBe("/");
          }
          const { back } = yield* signIn("2001:db8:abcd:1234:ffff:ffff:ffff:ffff");
          expect(back._tag === "Text" && back.status).toBe(429);
          // The next network is its own.
          const other = yield* signIn("2001:db8:abcd:1235::1");
          expect(redirectOf(other.back).location).toBe("/");
          expect(w.calls.filter(isTrade).length).toBe(POLICIES.signIns.limit + 1);
        }),
      );
    },
  );
});

describe("an address, as a key", () => {
  it.effect(
    "a digest of the network only the deployment can make, within it; never the address",
    () => {
      const taken: Array<string> = [];
      const inner = Limiter.memory();
      let real: Limiter["Service"] | undefined;
      const limiter = Layer.effect(
        Limiter,
        Effect.gen(function* () {
          real ??= yield* Effect.provide(Limiter, inner);
          const r = real;
          return Limiter.of({
            take: (policy, key) =>
              Effect.suspend(() => {
                taken.push(`${policy} ${key}`);
                return r.take(policy, key);
              }),
          });
        }),
      );
      const w = world({ github, limiter });
      return w.run(
        Effect.gen(function* () {
          yield* signIn("203.0.113.7");
          yield* signIn();
          yield* signIn("not an address");
          yield* signIn("2001:db8:abcd:1234::1");
          yield* signIn("2001:db8:abcd:1234::2");
          expect(taken.length).toBe(5);
          expect(taken[0]).toMatch(/^signIns http:\/\/localhost:8080\|address:[0-9a-f]{32}$/);
          expect(taken[0]?.includes("203.0.113.7")).toBe(false);
          // No address Cloudflare saw, or no address at all: one key for all such.
          expect(taken[1]).toBe("signIns http://localhost:8080|address:none");
          expect(taken[2]).toBe("signIns http://localhost:8080|address:none");
          // One IPv6 network: one key, whichever of its addresses.
          expect(taken[3]).toMatch(/\|address:[0-9a-f]{32}$/);
          expect(taken[4]).toBe(taken[3]);
          expect(taken[3]).not.toBe(taken[0]);
        }),
      );
    },
  );
});

describe("a refusal that says when to come back", () => {
  it.effect("says it in Retry-After", () =>
    Effect.gen(function* () {
      const reply = yield* refusalReply(refused(429, "later", 60), T0);
      expect(reply).toEqual({
        _tag: "Text",
        status: 429,
        body: "later",
        headers: { "retry-after": "60" },
      });
    }),
  );
});

describe("the limiter down at sign-in", () => {
  it.effect("503 with Retry-After 10, nothing traded, the sign-in's cookies kept", () => {
    const down = Layer.succeed(
      Limiter,
      Limiter.of({ take: () => Effect.fail(new LimiterDown({ reason: "the test's" })) }),
    );
    const w = world({ github, limiter: down });
    return w.run(
      Effect.gen(function* () {
        const { back } = yield* signIn("203.0.113.7");
        expect(back).toEqual({
          _tag: "Text",
          status: 503,
          body: APP_LIMITER_DOWN,
          headers: { "retry-after": "10" },
        });
        expect(w.calls.filter(isTrade).length).toBe(0);
        expect(w.logs.some((l) => l.includes("the limiter could not count"))).toBe(true);
      }),
    );
  });
});

describe("a sign-in state, the deployment's own", () => {
  it.effect("a state another deployment signed, with the same key, trades nothing here", () =>
    Effect.gen(function* () {
      const a = world({ github, publicUrl: "https://a.example.com" });
      const started = yield* a.run(
        Effect.gen(function* () {
          const auth = yield* Auth;
          return redirectOf(yield* auth.login(params("")));
        }),
      );
      const b = world({ github, publicUrl: "https://b.example.com" });
      yield* b.run(
        Effect.gen(function* () {
          const auth = yield* Auth;
          const back = redirectOf(
            yield* auth.loginCallback(
              withCookies(...started.cookies),
              params(`code=gh&state=${queryParam(started.location, "state")}`),
            ),
          );
          expect(back.location.startsWith("/?error=")).toBe(true);
          expect(b.calls.filter(isTrade).length).toBe(0);
        }),
      );
    }),
  );
});
