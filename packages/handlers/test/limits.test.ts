// The limits through the app: `/api/v1` past its bound for each kind of caller and on both its
// routes, the owner rule's writes counted as `WRITES` says, the App's credential spent on none,
// and no caller able to spend another's allowance. The walk (`ownerWalk.ts`) holds each
// owner-ruled route past its bound; this holds the rest, and rejects each wrong use of the
// limiter (`fixtures/limitPorts.ts`).
import { describe, expect, it } from "@effect/vitest";
import { Internal } from "@mergeloop/api/errors";
import { V1Budget } from "@mergeloop/api/routes";
import type { Caller, CurrentCaller } from "@mergeloop/auth";
import * as Effect from "effect/Effect";
import { HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import {
  Limiter,
  LimiterDown,
  type LimiterShape,
  OWNER_ONLY,
  POLICIES,
  POLLS_LIMITED,
  V1_LIMITED,
  V1BudgetLive,
  WRITES_LIMITED,
} from "../src/index.ts";
import {
  approvalOnTheAppsCredential,
  keyedByLogin,
  limiterFaultAs500,
  pollsCountedAsWrites,
  v1FaultAs500,
  v1KeyedByAHeader,
  v1KeyedByTheToken,
  v1Unscoped,
} from "./fixtures/limitPorts.ts";
import { githubAs, type OwnerKind } from "./ownerWalk.ts";
import { headersOf, KINDS, type Kind, TOKENS } from "./routes.ts";
import { type AppOptions, app, asCaller, req, session } from "./support.ts";

const V1 = "/api/v1/repos/o/r/pulls/1";
const V1_BATCH = "/api/v1/repos/o/r/pulls?numbers=1,2";

/** A limiter that refuses everything, or is down. */
const refusing = (how: "spent" | "down") =>
  Layer.succeed(
    Limiter,
    Limiter.of({
      take: () =>
        how === "down"
          ? Effect.fail(new LimiterDown({ reason: "the test's" }))
          : Effect.succeed(false),
    }),
  );

/**
 * A limiter down for `/api/v1`'s count alone; the rest, as the caller's GitHub lookups, counted in
 * memory, as before the route read GitHub.
 */
const v1Down = () => {
  const inner = Limiter.memory();
  let real: LimiterShape | undefined;
  return Layer.effect(
    Limiter,
    Effect.gen(function* () {
      real ??= yield* Effect.provide(Limiter, inner);
      const r = real;
      return Limiter.of({
        take: (p, k) =>
          p === "v1" ? Effect.fail(new LimiterDown({ reason: "the test's" })) : r.take(p, k),
      });
    }),
  );
};

/** An exact limiter in memory that also says every key it was asked about. */
const recording = () => {
  const keys: Array<string> = [];
  const inner = Limiter.memory();
  let real: LimiterShape | undefined;
  const layer = Layer.effect(
    Limiter,
    Effect.gen(function* () {
      real ??= yield* Effect.provide(Limiter, inner);
      const r = real;
      return Limiter.of({
        take: (p, k) =>
          Effect.suspend(() => {
            keys.push(`${p} ${k}`);
            return r.take(p, k);
          }),
      });
    }),
  );
  return { layer, keys };
};

const BEA = "PLANTED0second0user0token0h8";
const EVE = "PLANTED0third0user0token0j9";

/** A world whose GitHub is an organization that approved, the caller as `kind`'s GitHub says. */
const world = (kind: OwnerKind = "owner", options: AppOptions = {}) =>
  app({ github: githubAs(kind), ...options });

const sessions = Effect.gen(function* () {
  yield* session(TOKENS.user, { userId: 7001 });
  yield* session(TOKENS.other, { installations: [2], userId: 7001 });
  yield* session(BEA, { login: "bea", userId: 7002 });
  yield* session(EVE, { login: "eve", userId: 7003 });
});

const get = (path: string, headers: Record<string, string>) => req("GET", path, { headers });
const v1 = (kind: Kind, headers: Record<string, string> = {}, path = V1) =>
  get(path, { ...headersOf(kind), ...headers });
const as = (cookie: string) => ({ cookie: `mp_session=${cookie}` });

const setKey = (cookie: string) =>
  req("PUT", "/api/w/1/settings/api-keys/anthropic", {
    headers: { ...as(cookie), "content-type": "application/json" },
    body: JSON.stringify({ value: "sk-ant-a-key" }),
  });
const removeKey = (cookie: string) =>
  req("DELETE", "/api/w/1/settings/api-keys/openai", { headers: as(cookie) });
const start = (cookie: string) => req("POST", "/api/w/1/settings/chatgpt", { headers: as(cookie) });
const poll = (cookie: string) =>
  req("POST", "/api/w/1/settings/chatgpt/poll", { headers: as(cookie) });
const cancel = (cookie: string) =>
  req("DELETE", "/api/w/1/settings/chatgpt", { headers: as(cookie) });

describe("/api/v1, past its bound", () => {
  for (const path of [V1, V1_BATCH]) {
    it.effect(
      `${path}: each kind of caller counted after the caller's check, 429 as the Rust's`,
      () =>
        Effect.gen(function* () {
          for (const kind of KINDS) {
            const before = world();
            const was = yield* before.run(
              Effect.andThen(sessions, before.fetch(v1(kind, {}, path))),
            );
            const later = world("owner", { limiter: refusing("spent") });
            const now = yield* later.run(Effect.andThen(sessions, later.fetch(v1(kind, {}, path))));
            if (was.status === 401) {
              // No caller the check takes: refused before the count, as before.
              expect([kind, now.status, now.text]).toEqual([kind, was.status, was.text]);
            } else {
              expect([kind, now.status, now.text]).toEqual([kind, 429, V1_LIMITED]);
              expect(now.headers["retry-after"]).toBe("60");
              expect(now.headers["x-ratelimit-limit"]).toBe(String(POLICIES.v1.limit));
            }
          }
        }),
    );
  }

  it.effect("within the bound: the route's own answer, with the allowance said", () =>
    Effect.gen(function* () {
      const a = world();
      const r = yield* a.run(Effect.andThen(sessions, a.fetch(v1("user"))));
      expect([r.status, r.headers["x-ratelimit-limit"]]).toEqual([200, String(POLICIES.v1.limit)]);
    }),
  );

  it.effect("a call of the wrong shape is counted, and says the allowance like any other", () =>
    Effect.gen(function* () {
      const a = world();
      yield* a.run(
        Effect.gen(function* () {
          yield* sessions;
          for (let i = 0; i < POLICIES.v1.limit; i++) {
            const bad = yield* a.fetch(v1("user", {}, "/api/v1/repos/o/r/pulls/not-a-number"));
            expect([bad.status, bad.headers["x-ratelimit-limit"]]).toEqual([
              400,
              String(POLICIES.v1.limit),
            ]);
          }
          expect((yield* a.fetch(v1("user", {}, "/api/v1/repos/o/r/pulls"))).status).toBe(429);
        }),
      );
    }),
  );

  it.effect("its count down: served as it would be, with its header, logged, never a 500", () =>
    Effect.gen(function* () {
      for (const kind of ["user", "token"] as const) {
        const before = world();
        const was = yield* before.run(Effect.andThen(sessions, before.fetch(v1(kind))));
        const later = world("owner", { limiter: v1Down() });
        const now = yield* later.run(Effect.andThen(sessions, later.fetch(v1(kind))));
        expect([kind, now.status, now.text, now.headers["x-ratelimit-limit"]]).toEqual([
          kind,
          was.status,
          was.text,
          String(POLICIES.v1.limit),
        ]);
        expect(later.logs.some((l) => l.includes("could not count a v1 call"))).toBe(true);
      }
    }),
  );

  it.effect("one person is one caller; another's calls spend none of theirs", () =>
    Effect.gen(function* () {
      const a = world();
      yield* a.run(
        Effect.gen(function* () {
          yield* sessions;
          for (let i = 0; i < POLICIES.v1.limit; i++) {
            expect((yield* a.fetch(v1("user"))).status).not.toBe(429);
          }
          expect((yield* a.fetch(v1("user"))).status).toBe(429);
          // The same caller, another User-Agent; and their other session: still themselves.
          expect((yield* a.fetch(v1("user", { "user-agent": "x" }))).status).toBe(429);
          expect((yield* a.fetch(v1("other"))).status).toBe(429);
          // Another user, and a token: their own.
          expect((yield* a.fetch(get(V1, as(BEA)))).status).not.toBe(429);
          expect((yield* a.fetch(v1("token"))).status).not.toBe(429);
        }),
      );
    }),
  );

  it.effect("a token is keyed by a digest only the deployment can make, never by itself", () =>
    Effect.gen(function* () {
      const r = recording();
      const a = world("owner", { limiter: r.layer });
      yield* a.run(Effect.andThen(sessions, a.fetch(v1("token"))));
      const key = r.keys.find((k) => k.startsWith("v1 "));
      expect(key).toMatch(/^v1 http:\/\/localhost:8080\|token:[0-9a-f]{32}$/);
      expect(key).not.toContain(TOKENS.token);
      // Not the token's bare SHA-256, which anyone holding the token could recompute.
      const bare = yield* Effect.promise(async () =>
        [
          ...new Uint8Array(
            await crypto.subtle.digest("SHA-256", new TextEncoder().encode(TOKENS.token)),
          ),
        ]
          .slice(0, 16)
          .map((b) => b.toString(16).padStart(2, "0"))
          .join(""),
      );
      expect(key).not.toContain(bare);
    }),
  );

  it.effect("two deployments on one account never share a count, on two hosts or two paths", () =>
    Effect.gen(function* () {
      const shared = Limiter.memory();
      const spend = (publicUrl: string, n: number) => {
        const a = app({ github: githubAs("owner"), limiter: shared, publicUrl });
        return a.run(
          Effect.gen(function* () {
            yield* sessions;
            let last = 0;
            for (let i = 0; i < n; i++) last = (yield* a.fetch(v1("user"))).status;
            return last;
          }),
        );
      };
      expect(yield* spend("https://example.com/a", POLICIES.v1.limit + 1)).toBe(429);
      expect(yield* spend("https://example.com/b", 1)).not.toBe(429);
      expect(yield* spend("https://staging.example.com", 1)).not.toBe(429);
    }),
  );
});

describe("the owner rule's writes, counted as WRITES says", () => {
  it.effect("a caller's tenth counted write a minute is their last; another's are their own", () =>
    Effect.gen(function* () {
      const a = world();
      yield* a.run(
        Effect.gen(function* () {
          yield* sessions;
          for (let i = 0; i < POLICIES.writes.limit; i++) {
            expect((yield* a.fetch(setKey(TOKENS.user))).status).toBe(200);
          }
          const past = yield* a.fetch(setKey(TOKENS.user));
          expect([past.status, past.text, past.headers["retry-after"]]).toEqual([
            429,
            WRITES_LIMITED,
            "60",
          ]);
          // Their other session is the same person; another owner is not.
          expect((yield* a.fetch(setKey(TOKENS.other))).status).not.toBe(200);
          expect((yield* a.fetch(setKey(BEA))).status).toBe(200);
          // Removing a key is never refused for a count.
          for (let i = 0; i < 20; i++)
            expect((yield* a.fetch(removeKey(TOKENS.user))).status).toBe(200);
        }),
      );
    }),
  );

  it.effect("a sign-in polled every five seconds for a minute, then cancelled: never refused", () =>
    Effect.gen(function* () {
      const a = world("owner", { providers: { poll: () => "pending" } });
      yield* a.run(
        Effect.gen(function* () {
          yield* sessions;
          expect((yield* a.fetch(start(TOKENS.user))).status).toBe(200);
          for (let i = 0; i < 12; i++) expect((yield* a.fetch(poll(TOKENS.user))).status).toBe(200);
          expect((yield* a.fetch(cancel(TOKENS.user))).status).toBe(200);
        }),
      );
    }),
  );

  it.effect("polls past one a second are refused, as polls", () =>
    Effect.gen(function* () {
      const a = world("owner", { providers: { poll: () => "pending" } });
      yield* a.run(
        Effect.gen(function* () {
          yield* sessions;
          yield* a.fetch(start(TOKENS.user));
          for (let i = 0; i < POLICIES.polls.limit; i++) yield* a.fetch(poll(TOKENS.user));
          const past = yield* a.fetch(poll(TOKENS.user));
          expect([past.status, past.text]).toEqual([429, POLLS_LIMITED]);
        }),
      );
    }),
  );

  it.effect("members refused over and over leave the owner every write", () =>
    Effect.gen(function* () {
      // GitHub: `ada` (7001) owns `o`; `bea` and `eve` are members.
      const a = app({
        github: (call) =>
          call.path === "/user/memberships/orgs/o" && !call.token.includes("user0session")
            ? [
                200,
                "",
                JSON.stringify({
                  state: "active",
                  role: "member",
                  organization: { login: "o", id: 7001 },
                }),
              ]
            : githubAs("owner")(call),
      });
      yield* a.run(
        Effect.gen(function* () {
          yield* sessions;
          for (let i = 0; i < 40; i++) {
            for (const m of [BEA, EVE]) {
              const r = yield* a.fetch(setKey(m));
              expect([r.status, r.text]).toEqual([403, OWNER_ONLY]);
            }
          }
          expect((yield* a.fetch(setKey(TOKENS.user))).status).toBe(200);
          expect((yield* a.fetch(removeKey(TOKENS.user))).status).toBe(200);
        }),
      );
    }),
  );

  it.effect("no write asks GitHub with the App's own credential", () =>
    Effect.gen(function* () {
      const asked = (owners: AppOptions["owners"]) => {
        const a = world("owner", owners ? { owners } : {});
        return a.run(
          Effect.gen(function* () {
            yield* sessions;
            for (const r of [setKey, removeKey, start, poll, cancel])
              yield* a.fetch(r(TOKENS.user));
            return a.repo.calls.filter((c) => c.path.startsWith("/app/")).length;
          }),
        );
      };
      expect(yield* asked(undefined)).toBe(0);
      expect(yield* asked(approvalOnTheAppsCredential)).toBeGreaterThan(0);
    }),
  );

  it.effect("the limiter down: 503 for a counted write, nothing done; a free one goes on", () =>
    Effect.gen(function* () {
      const a = world("owner", { limiter: refusing("down") });
      yield* a.run(
        Effect.gen(function* () {
          yield* sessions;
          const r = yield* a.fetch(setKey(TOKENS.user));
          expect([r.status, r.headers["retry-after"]]).toEqual([503, "10"]);
          expect(a.logs.some((l) => l.includes("the limiter could not count a write"))).toBe(true);
          expect((yield* a.fetch(removeKey(TOKENS.user))).status).toBe(200);
        }),
      );
    }),
  );
});

describe("the limiter used subtly wrong", () => {
  it.effect("polls counted as writes: a normal sign-in refused fifty seconds in", () =>
    Effect.gen(function* () {
      const signIn = (owners: AppOptions["owners"]) => {
        const a = world("owner", {
          providers: { poll: () => "pending" },
          ...(owners ? { owners } : {}),
        });
        return a.run(
          Effect.gen(function* () {
            yield* sessions;
            yield* a.fetch(start(TOKENS.user));
            const statuses: Array<number> = [];
            for (let i = 0; i < 12; i++) statuses.push((yield* a.fetch(poll(TOKENS.user))).status);
            return statuses.includes(429);
          }),
        );
      };
      expect(yield* signIn(undefined)).toBe(false);
      expect(yield* signIn(pollsCountedAsWrites)).toBe(true);
    }),
  );

  it.effect("keyed by the login as a session spells it: two spellings, two allowances", () =>
    Effect.gen(function* () {
      const twice = (owners: AppOptions["owners"]) => {
        const a = world("owner", owners ? { owners } : {});
        return a.run(
          Effect.gen(function* () {
            yield* session(TOKENS.user, { login: "ada", userId: 7001 });
            yield* session(BEA, { login: "ADA", userId: 7001 });
            for (let i = 0; i < POLICIES.writes.limit; i++) yield* a.fetch(setKey(TOKENS.user));
            return (yield* a.fetch(setKey(BEA))).status;
          }),
        );
      };
      expect(yield* twice(undefined)).toBe(429);
      expect(yield* twice(keyedByLogin)).toBe(200);
    }),
  );

  it.effect("the limiter's fault a 500: it is 503, nothing done", () =>
    Effect.gen(function* () {
      const answer = (owners: AppOptions["owners"]) => {
        const a = world("owner", { limiter: refusing("down"), ...(owners ? { owners } : {}) });
        return a.run(
          Effect.andThen(
            sessions,
            Effect.map(a.fetch(setKey(TOKENS.user)), (r) => r.status),
          ),
        );
      };
      expect(yield* answer(undefined)).toBe(503);
      expect(yield* answer(limiterFaultAs500)).toBe(500);
    }),
  );

  it.effect(
    "/api/v1 keyed by a header, by the token itself, without its scope, or its fault a 500",
    () =>
      Effect.gen(function* () {
        const past = (v1Budget: AppOptions["v1Budget"]) => {
          const a = world("owner", v1Budget ? { v1Budget } : {});
          return a.run(
            Effect.gen(function* () {
              yield* sessions;
              let last = 0;
              for (let i = 0; i <= POLICIES.v1.limit; i++) {
                last = (yield* a.fetch(v1("user", { "user-agent": `ua${i}` }))).status;
              }
              return last;
            }),
          );
        };
        expect(yield* past(undefined)).toBe(429);
        expect(yield* past(v1KeyedByAHeader)).not.toBe(429);
        // The token in a counter's name.
        const r = recording();
        const t = world("owner", { limiter: r.layer, v1Budget: v1KeyedByTheToken });
        yield* t.run(Effect.andThen(sessions, t.fetch(v1("token"))));
        expect(r.keys.some((k) => k.includes(TOKENS.token))).toBe(true);
        // Unscoped: two deployments share.
        const shared = Limiter.memory();
        const spend = (publicUrl: string, n: number) => {
          const a = app({
            github: githubAs("owner"),
            limiter: shared,
            publicUrl,
            v1Budget: v1Unscoped,
          });
          return a.run(
            Effect.gen(function* () {
              yield* sessions;
              let last = 0;
              for (let i = 0; i < n; i++) last = (yield* a.fetch(v1("user"))).status;
              return last;
            }),
          );
        };
        yield* spend("https://example.com/a", POLICIES.v1.limit + 1);
        expect(yield* spend("https://example.com/b", 1)).toBe(429);
        const down = (v1Budget: AppOptions["v1Budget"]) => {
          const a = world("owner", {
            limiter: refusing("down"),
            ...(v1Budget ? { v1Budget } : {}),
          });
          return a.run(
            Effect.andThen(
              sessions,
              Effect.map(a.fetch(v1("user")), (r) => r.status),
            ),
          );
        };
        expect(yield* down(undefined)).not.toBe(500);
        expect(yield* down(v1FaultAs500)).toBe(500);
      }),
  );
});

describe("/api/v1, an internal error", () => {
  it.effect("is logged with its reason, and answered 500 with the allowance said", () =>
    Effect.gen(function* () {
      const a = app();
      yield* a.run(
        Effect.gen(function* () {
          const budget = yield* Effect.provide(
            V1Budget,
            V1BudgetLive.pipe(Layer.provide(Limiter.memory())),
          );
          const caller = {
            _tag: "User",
            signedIn: { login: "ada", userId: 7001 },
          } as unknown as Caller;
          // The middleware alone, around a handler that fails: it reads nothing of the request
          // but the caller.
          const call = budget(
            Effect.fail(new Internal({ message: "the store failed: PLANTED0why" })) as never,
            { endpoint: { name: "pull" } } as never,
          ) as unknown as Effect.Effect<
            HttpServerResponse.HttpServerResponse,
            never,
            CurrentCaller
          >;
          const answer = yield* asCaller(caller, call);
          const web = HttpServerResponse.toWeb(answer);
          expect([web.status, web.headers.get("x-ratelimit-limit")]).toEqual([
            500,
            String(POLICIES.v1.limit),
          ]);
          expect(yield* Effect.promise(() => web.text())).toBe("internal error");
          expect(
            a.logs.some((l) => l.includes("internal error") && l.includes("PLANTED0why")),
          ).toBe(true);
        }),
      );
    }),
  );
});
