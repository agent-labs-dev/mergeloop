// The App's credential, spent with care: no caller can make the server use it (its JWT, or an
// installation's token) at more than its allowance a minute, on any route, refused or served,
// signed in or with a token alone; a caller with no rights the least. An installation's token is
// minted once and kept, not minted per request.
import { describe, expect, it } from "@effect/vitest";
import type { Caller } from "@mergeloop/auth";
import { RepoName } from "@mergeloop/core";
import { InstallationTokens } from "@mergeloop/github";
import { GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { app as APP, appJson } from "../../auth/test/support.ts";
import {
  APP_LIMITED,
  appKeyOf,
  GitHubAccess,
  Limiter,
  LimiterDown,
  LOOKUPS_LIMITED,
  POLICIES,
} from "../src/index.ts";
import { appSpentAfter } from "./fixtures/appPorts.ts";
import { headersOf, keyOf, ROUTES, TOKENS } from "./routes.ts";
import {
  type Answer,
  type AppOptions,
  app,
  asCaller,
  type Call,
  github,
  req,
  toolCall,
} from "./support.ts";
import { httpRequest, passingTime, seed, seedStripe, signInAs } from "./walk.ts";

/** A request with the App's JWT: the App asking as itself. */
const isJwt = (c: Call) => c.token.startsWith("eyJ");
/** A request with an installation's token. */
const isInstallation = (c: Call) => c.token.startsWith("ghs_");
/** Either: the App's credential spent. */
const isApp = (c: Call) => isJwt(c) || isInstallation(c);
const isMint = (c: Call) => /^\/app\/installations\/\d+\/access_tokens$/.test(c.path);
const isLookup = (c: Call) => isJwt(c) && /^\/repos\/[^/]+\/[^/]+\/installation$/.test(c.path);

/** The fixed windows a span of the clock touches, as the limiter counts them. */
const windows = (from: number, to: number, periodSecs: number) =>
  Math.floor(to / (periodSecs * 1000)) - Math.floor(from / (periodSecs * 1000)) + 1;

/** A token that reads `p/q`, a repo MergeLoop is not on; GitHub otherwise as the walk's. */
const strangerGitHub = (call: Call) => {
  if (call.path === "/repos/p/q") {
    return [
      200,
      "",
      JSON.stringify({
        id: 900,
        full_name: "p/q",
        private: false,
        permissions: { pull: true, push: false, admin: false },
      }),
    ] as const;
  }
  if (call.path === "/repos/p/q/installation") return [404, "", "{}"] as const;
  return github(call);
};

/**
 * `request` sent `times`, each answer with the calls to GitHub it made. `tick`: the clock passing
 * as each waits (`passingTime`), for a walk of routes that wait on it; else it stands still, so
 * every request falls in one window.
 */
const repeat = (
  a: ReturnType<typeof app>,
  times: number,
  request: () => Request,
  tick = false,
): Effect.Effect<Array<{ answer: Answer; calls: Array<Call> }>, unknown, never> =>
  Effect.gen(function* () {
    const out: Array<{ answer: Answer; calls: Array<Call> }> = [];
    for (let i = 0; i < times; i++) {
      const from = a.calls.length;
      const answer = yield* tick ? passingTime(a.fetch(request())) : a.fetch(request());
      out.push({ answer, calls: a.calls.slice(from) });
    }
    return out;
    // biome-ignore lint/suspicious/noExplicitAny: the world's services.
  }) as any;

describe("a caller who repeats a call", () => {
  // Every route, as each caller with a credential, sent past every allowance: what the App's
  // credential spent stays within the allowance of each window the run spanned.
  const REPEATS = POLICIES.app.limit + POLICIES.lookups.limit + 5;
  for (const route of ROUTES) {
    it.effect(
      `${keyOf(route)}: the App's credential within its allowance, a token minted once`,
      () =>
        Effect.gen(function* () {
          const out: Array<string> = [];
          for (const kind of ["user", "other", "token"] as const) {
            const options: AppOptions = route.github?.seed ? { seed: route.github.seed } : {};
            const a = app(options);
            yield* a.run(
              Effect.gen(function* () {
                const request = yield* seed;
                yield* signInAs(route);
                a.repo.fault = route.github?.fault;
                seedStripe(a.stripe);
                const start = yield* Clock.currentTimeMillis;
                const from = a.calls.length;
                const steps = yield* repeat(
                  a,
                  REPEATS,
                  () => httpRequest(route, kind, request),
                  true,
                );
                const end = yield* Clock.currentTimeMillis;
                const calls = a.calls.slice(from);
                // Each call that asks the App takes one of `app` or of `lookups` first: no more
                // calls can reach it than both allow in each window the run spanned.
                const touched = steps.filter((s) => s.calls.some(isApp)).length;
                const allowed = POLICIES.app.limit + POLICIES.lookups.limit;
                const bound = allowed * windows(start, end, POLICIES.app.periodSecs);
                if (touched > bound) {
                  out.push(
                    `as ${kind}: ${touched} of ${REPEATS} calls used the App, past ${bound}`,
                  );
                }
                const mints = calls.filter(isMint).map((c) => c.path);
                if (mints.length > new Set(mints).size) {
                  out.push(`as ${kind}: minted ${mints.length} tokens: ${[...new Set(mints)]}`);
                }
              }),
            );
          }
          expect(out).toEqual([]);
        }),
      120_000,
    );
  }
});

describe("the App's credential, bounded per caller", () => {
  it.effect(
    "a stranger's token on a repo MergeLoop is not on: the App asked ten times a minute",
    () =>
      Effect.gen(function* () {
        const a = app({ github: strangerGitHub });
        yield* a.run(
          Effect.gen(function* () {
            const ask = () =>
              req("GET", "/api/w/1/repos/p/q/config", {
                headers: { authorization: `Bearer ${TOKENS.token}` },
              });
            const steps = yield* repeat(a, POLICIES.lookups.limit + 15, ask);
            const lookups = steps.flatMap((s) => s.calls).filter(isLookup).length;
            // Ten: a caller who has shown no right is bounded tighter than `app`'s thirty.
            expect(lookups).toBe(10);
            const first = steps[0]?.answer;
            expect([first?.status, first?.text]).toEqual([
              404,
              "MergeLoop is not installed on p/q.",
            ]);
            const past = steps[POLICIES.lookups.limit]?.answer;
            expect([past?.status, past?.text, past?.headers["retry-after"]]).toEqual([
              429,
              LOOKUPS_LIMITED,
              "60",
            ]);
            // Another stranger's are their own: asked, and answered as the first was at first.
            const theirs = yield* repeat(a, 1, () =>
              req("GET", "/api/w/1/repos/p/q/config", {
                headers: { authorization: "Bearer ghp_y" },
              }),
            );
            expect([theirs[0]?.answer.status, theirs[0]?.answer.text]).toEqual([
              404,
              "MergeLoop is not installed on p/q.",
            ]);
            expect(theirs[0]?.calls.filter(isLookup).length).toBe(1);
          }),
        );
      }),
  );

  it.effect(
    "a workspace's repo config read again and again: one token, then 429, the App not asked",
    () =>
      Effect.gen(function* () {
        const a = app();
        yield* a.run(
          Effect.gen(function* () {
            yield* seed;
            const read = () =>
              req("GET", "/api/w/1/repos/o/r/config", { headers: headersOf("user") });
            const steps = yield* repeat(a, POLICIES.app.limit + 5, read);
            const calls = steps.flatMap((s) => s.calls);
            expect(calls.filter(isMint).length).toBe(1);
            for (const s of steps.slice(0, POLICIES.app.limit)) expect(s.answer.status).toBe(200);
            for (const s of steps.slice(POLICIES.app.limit)) {
              expect([s.answer.status, s.answer.text, s.answer.headers["retry-after"]]).toEqual([
                429,
                APP_LIMITED,
                "60",
              ]);
              expect(s.calls.filter(isApp)).toEqual([]);
            }
          }),
        );
      }),
  );

  it.effect("a repo turned on again and again by its admin: the App asked 30 times a minute", () =>
    Effect.gen(function* () {
      const route = ROUTES.find((r) => keyOf(r) === "repos.setRepo/admin");
      if (route === undefined) throw new Error("no admin setRepo");
      const a = app(route.github?.seed ? { seed: route.github.seed } : {});
      yield* a.run(
        Effect.gen(function* () {
          const request = yield* seed;
          const steps = yield* repeat(a, POLICIES.app.limit + 5, () =>
            httpRequest(route, "user", request),
          );
          const asked = steps.filter((s) => s.calls.some(isLookup));
          expect(asked.length).toBe(POLICIES.app.limit);
          for (const s of steps.slice(POLICIES.app.limit)) {
            expect([s.answer.status, s.answer.text]).toEqual([429, APP_LIMITED]);
            expect(s.calls.filter(isApp)).toEqual([]);
          }
        }),
      );
    }),
  );

  it.effect("the App's key replaced: none of the old key's tokens used", () =>
    Effect.gen(function* () {
      const a = app({ hostedApp: false });
      yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          const vault = yield* Vault;
          yield* vault.set(Scope.instance, GITHUB_APP, appJson());
          const read = () =>
            req("GET", "/api/w/1/repos/o/r/config", { headers: headersOf("user") });
          yield* repeat(a, 2, read);
          expect(a.calls.filter(isMint).length).toBe(1);
          // The same App, its key rotated: a new App to the cache, its tokens minted anew.
          yield* vault.set(
            Scope.instance,
            GITHUB_APP,
            appJson({ ...APP, pem: Redacted.make(`${Redacted.value(APP.pem)}\n`) }),
          );
          const [after] = yield* repeat(a, 1, read);
          expect(after?.answer.status).toBe(200);
          expect(a.calls.filter(isMint).length).toBe(2);
        }),
      );
    }),
  );

  it.effect("the limiter down: 503, Retry-After 10, the App not asked", () =>
    Effect.gen(function* () {
      const a = app({
        limiter: Layer.succeed(
          Limiter,
          Limiter.of({
            take: (policy) =>
              policy === "app" || policy === "lookups"
                ? Effect.fail(new LimiterDown({ reason: "the test's" }))
                : Effect.succeed(true),
          }),
        ),
      });
      yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          const [step] = yield* repeat(a, 1, () =>
            req("GET", "/api/w/1/repos/o/r/config", { headers: headersOf("user") }),
          );
          expect([step?.answer.status, step?.answer.headers["retry-after"]]).toEqual([503, "10"]);
          expect(step?.calls.filter(isApp)).toEqual([]);
          // A token's first question about a repo, the lookup the limiter cannot count: the same.
          const [looked] = yield* repeat(a, 1, () =>
            req("GET", "/api/w/1/repos/o/r/config", { headers: headersOf("token") }),
          );
          expect([looked?.answer.status, looked?.answer.headers["retry-after"]]).toEqual([
            503,
            "10",
          ]);
          expect(looked?.calls.filter(isApp)).toEqual([]);
          // Through MCP, the agent is told when to come back.
          const viaMcp = yield* a.fetch(
            toolCall("get_repo_config", { workspace: 1, repo: "o/r" }, TOKENS.token),
          );
          const result = (
            JSON.parse(viaMcp.text) as { result: { _meta?: Record<string, unknown> } }
          ).result;
          expect(result._meta).toMatchObject({ status: 503, retry_after: 10 });
          expect(a.logs.some((l) => l.includes("the limiter could not count"))).toBe(true);
        }),
      );
    }),
  );

  it.effect("rejects the bound applied after the App is asked", () =>
    Effect.gen(function* () {
      const a = app({ access: appSpentAfter });
      yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          const steps = yield* repeat(a, POLICIES.app.limit + 5, () =>
            req("GET", "/api/w/1/repos/o/r/config", { headers: headersOf("user") }),
          );
          // The wrong port: past the bound, still the App's credential spent.
          const spentPast = steps
            .slice(POLICIES.app.limit)
            .filter((s) => s.calls.some(isApp)).length;
          expect(spentPast).toBeGreaterThan(0);
        }),
      );
    }),
  );
});

/** A limiter that counts as `Limiter.memory` does, and says every key it was asked about. */
const recordingLimiter = () => {
  const taken: Array<string> = [];
  const inner = Limiter.memory();
  let real: Limiter["Service"] | undefined;
  const layer = Layer.effect(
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
  return { layer, taken };
};

describe("the App's credential, each use counted once and only where it is spent", () => {
  it.effect("the App's identity is asked once, not once a request", () =>
    Effect.gen(function* () {
      // A repo with MergeLoop's own open PR: reading its config asks who MergeLoop's bot is.
      const withOurPull = ROUTES.find((r) =>
        r.github?.seed?.pulls?.some((p) => p.user?.login === "mp[bot]"),
      )?.github?.seed;
      if (withOurPull === undefined) throw new Error("no seed with MergeLoop's PR");
      const a = app({ seed: withOurPull });
      yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          const steps = yield* repeat(a, 10, () =>
            req("GET", "/api/w/1/repos/o/r/config", { headers: headersOf("user") }),
          );
          expect(steps.every((s) => s.answer.status === 200)).toBe(true);
          const identity = a.calls.filter((c) => isJwt(c) && c.path === "/app");
          expect(identity.length).toBe(1);
          expect(a.calls.filter(isMint).length).toBe(1);
        }),
      );
    }),
  );

  it.effect(
    "a repo the caller's check already knows asks the App nothing, and spends no lookup",
    () =>
      Effect.gen(function* () {
        const a = app();
        yield* a.run(
          Effect.gen(function* () {
            yield* seed;
            const steps = yield* repeat(a, POLICIES.lookups.limit + 5, () =>
              req("GET", "/api/w/1/repos/o/r/config", { headers: headersOf("token") }),
            );
            expect(steps.map((s) => s.answer.status)).toEqual(steps.map(() => 200));
            expect(a.calls.filter(isLookup).length).toBe(1);
          }),
        );
      }),
  );

  it.effect("one refused its admin check spends nothing: 403 each time, never 429", () =>
    Effect.gen(function* () {
      const { layer, taken } = recordingLimiter();
      const a = app({ limiter: layer });
      yield* a.run(
        Effect.gen(function* () {
          const request = yield* seed;
          const route = ROUTES.find((r) => keyOf(r) === "repos.setRepo");
          if (route === undefined) throw new Error("no setRepo");
          const steps = yield* repeat(a, POLICIES.app.limit + 5, () =>
            httpRequest(route, "token", request),
          );
          expect(steps.every((s) => s.answer.status === 403)).toBe(true);
          expect(taken.filter((t) => t.startsWith("app "))).toEqual([]);
        }),
      );
    }),
  );

  it.effect("a key is the deployment's and the caller's, never a token as sent", () =>
    Effect.gen(function* () {
      const { layer, taken } = recordingLimiter();
      const a = app({ limiter: layer, github: strangerGitHub });
      yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* repeat(a, 1, () =>
            req("GET", "/api/w/1/repos/p/q/config", {
              headers: { authorization: `Bearer ${TOKENS.token}` },
            }),
          );
          yield* repeat(a, 1, () =>
            req("GET", "/api/w/1/repos/o/r/config", { headers: headersOf("user") }),
          );
          const keys = taken.filter((t) => t.startsWith("app ") || t.startsWith("lookups "));
          expect(keys.length).toBe(2);
          for (const k of keys) {
            expect(k.split(" ")[1]?.startsWith("http://localhost:8080|")).toBe(true);
            expect(k.includes(TOKENS.token)).toBe(false);
          }
          expect(keys.some((k) => /\|token:[0-9a-f]{32}$/.test(k))).toBe(true);
          expect(keys.some((k) => k.endsWith("|login:ada"))).toBe(true);
        }),
      );
    }),
  );
});

describe("the name the App's tokens are kept under", () => {
  it.effect("a digest of the App's id and key: never the key, another for another key", () =>
    Effect.gen(function* () {
      const key = Redacted.make(
        "-----BEGIN PRIVATE KEY-----\nPLANTED0key0h8\n-----END PRIVATE KEY-----",
      );
      const name = yield* appKeyOf(1, key);
      expect(name).toMatch(/^[0-9a-f]{64}$/);
      expect(name.includes("PLANTED0key0h8")).toBe(false);
      expect(yield* appKeyOf(1, key)).toBe(name);
      expect(yield* appKeyOf(2, key)).not.toBe(name);
      expect(yield* appKeyOf(1, Redacted.make(`${Redacted.value(key)}\n`))).not.toBe(name);
    }),
  );
});

describe("the App's reads of its installations", () => {
  it.effect("take the kept token: one mint across requests, not one a request", () =>
    Effect.gen(function* () {
      const a = app();
      yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          const access = yield* Effect.provide(
            GitHubAccess,
            GitHubAccess.layer.pipe(
              Layer.provide(Layer.mergeAll(InstallationTokens.memory(), Limiter.memory())),
            ),
          );
          const caller = {
            _tag: "User",
            signedIn: { login: "ada", userId: 7001 },
          } as unknown as Caller;
          for (let i = 0; i < 3; i++) {
            yield* asCaller(
              caller,
              access.withInstallation(1, (inst) =>
                Effect.orDie(inst.installations.repositories(1)),
              ),
            );
          }
          expect(a.calls.filter(isMint).length).toBe(1);
        }),
      );
    }),
  );
});

describe("a call for an installation carries that installation's token", () => {
  /** GitHubAccess over the world, with its own kept tokens and limiter. */
  const accessIn = Effect.provide(
    GitHubAccess,
    GitHubAccess.layer.pipe(
      Layer.provide(Layer.mergeAll(InstallationTokens.memory(), Limiter.memory())),
    ),
  );
  const caller = { _tag: "User", signedIn: { login: "ada", userId: 7001 } } as unknown as Caller;
  /** The installation each call to `/installation/repositories` was made with. */
  const listedAs = (calls: ReadonlyArray<Call>) =>
    calls
      .filter((c) => c.path.startsWith("/installation/repositories"))
      .map((c) => /^ghs_FAKE0installation(\d+)0token$/.exec(c.token)?.[1] ?? c.token);

  it.effect("from one installation's scope, another's call carries the other's token", () =>
    Effect.gen(function* () {
      const a = app();
      yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          const access = yield* accessIn;
          const from = a.calls.length;
          const inner: Array<Call> = [];
          yield* asCaller(
            caller,
            access.withInstallation(1, (inst) =>
              Effect.gen(function* () {
                yield* Effect.orDie(inst.installations.repositories(1));
                yield* Effect.orDie(inst.installations.repositories(2));
                // A call for installation 2 inside installation 1's scope, through its clients.
                const mark = a.calls.length;
                yield* access.withInstallation(2, (two) =>
                  Effect.andThen(
                    Effect.orDie(two.installations.repositories(2)),
                    Effect.ignore(two.files.configFile(Option.getOrThrow(RepoName.parse("o/r")))),
                  ),
                );
                inner.push(...a.calls.slice(mark));
              }),
            ),
          );
          expect(listedAs(a.calls.slice(from))).toEqual(["1", "2", "2"]);
          // Every request the inner scope made, its clients' too, with installation 2's token.
          const tokens = inner.filter((c) => c.token.startsWith("ghs_")).map((c) => c.token);
          expect(tokens.length).toBeGreaterThan(1);
          expect([...new Set(tokens)]).toEqual(["ghs_FAKE0installation20token"]);
        }),
      );
    }),
  );

  it.effect("two requests at once, for two installations: each its own token", () =>
    Effect.gen(function* () {
      const a = app();
      yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          const access = yield* accessIn;
          const from = a.calls.length;
          const one = (id: number) =>
            asCaller(
              caller,
              access.withInstallation(id, (inst) =>
                Effect.andThen(Effect.yieldNow, Effect.orDie(inst.installations.repositories(id))),
              ),
            );
          yield* Effect.all([one(1), one(2), one(1), one(2)], { concurrency: "unbounded" });
          expect(listedAs(a.calls.slice(from)).sort()).toEqual(["1", "1", "2", "2"]);
        }),
      );
    }),
  );
});
