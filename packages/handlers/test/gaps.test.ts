// What the mutation pass found unwatched, each held here by what a user or the log would see.
import { describe, it } from "@effect/vitest";

import { RepoName } from "@mergeloop/core";
import { CHATGPT_DEVICE_LOGIN, Scope, SecretRowsError, Vault } from "@mergeloop/vault";
import { Projection, Workspaces } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import type { TestClock } from "effect/testing";
import { expect } from "vitest";
import { fixedAt, InstanceDefaults, RUST_DEFAULTS } from "../src/index.ts";
import { headersOf, TOKENS } from "./routes.ts";
import {
  type AppOptions,
  app,
  type Call,
  DEVICE,
  github,
  HOUR,
  MIN,
  req,
  type Scripted,
  session,
  T0,
  T0_SECS,
  userToken,
} from "./support.ts";

const user = headersOf("user");
const testClock = Effect.withFiber((f) =>
  Effect.succeed(f.getRef(Clock.Clock) as TestClock.TestClock),
);

/** A world with the user signed in. */
const signedIn = (options: AppOptions = {}) => {
  const a = app(options);
  const run = <A, E, R>(self: Effect.Effect<A, E, R>) =>
    a.run(Effect.andThen(session(TOKENS.user), self) as Effect.Effect<A, E, never>);
  return { a, run };
};

describe("InstanceDefaults, from the Worker's bindings", () => {
  const read = (env: Record<string, string>) =>
    Effect.runSync(
      Effect.result(
        Effect.provide(
          Effect.service(InstanceDefaults),
          InstanceDefaults.layerConfig.pipe(
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
          ),
        ),
      ),
    );

  it("are the Rust's when nothing is bound", () => {
    expect(read({})).toEqual(Result.succeed(RUST_DEFAULTS));
  });

  it("take what is bound over them", () => {
    const got = read({
      MERGELOOP_LABEL: "queue",
      MERGELOOP_BATCH_SIZE: "+3",
      MERGELOOP_PROVIDER: "openai",
      MERGELOOP_MODEL: "gpt-6-luna",
      MERGELOOP_EFFORT: "high",
    });
    if (Result.isFailure(got)) throw new Error(String(got.failure));
    expect(got.success.label).toBe("queue");
    expect(got.success.batch_size).toBe(3);
    expect(got.success.agent).toMatchObject({
      provider: "openai",
      model: "gpt-6-luna",
      effort: "high",
    });
  });

  it("need a model for a provider but Anthropic", () => {
    const got = read({ MERGELOOP_PROVIDER: "openai" });
    expect(Result.isFailure(got) && got.failure.message).toContain(
      "MERGELOOP_MODEL: set the OpenAI model",
    );
    expect(Result.isFailure(read({ MERGELOOP_PROVIDER: "nobody" }))).toBe(true);
  });

  it("take a batch size of whole digits only", () => {
    for (const bad of ["2.5", "0x10", "-1", "1e2", " 4", "8 "]) {
      expect([bad, Result.isFailure(read({ MERGELOOP_BATCH_SIZE: bad }))]).toEqual([bad, true]);
    }
  });

  it("stop the Worker on settings no queue can run on, saying why", () => {
    const zero = read({ MERGELOOP_BATCH_SIZE: "0" });
    expect(Result.isFailure(zero) && zero.failure.message).toContain(
      "batch_size: 0 merges nothing",
    );
    expect(Result.isFailure(read({ MERGELOOP_EFFORT: "huge" }))).toBe(true);
    expect(Result.isFailure(read({ MERGELOOP_LABEL: "a,b" }))).toBe(true);
  });
});

describe("an internal error", () => {
  it.effect("is 500 `internal error`, and the log names what failed, by its tag", () => {
    const { a, run } = signedIn({
      vault: (v) => ({
        ...v,
        status: () => Effect.fail(new SecretRowsError({ message: "D1 is down", cause: "x" })),
      }),
    });
    return run(
      Effect.gen(function* () {
        const res = yield* a.fetch(req("GET", "/api/w/1/settings", { headers: user }));
        expect([res.status, res.text]).toEqual([500, "internal error"]);
        expect(a.logs.some((l) => l.includes("the vault: SecretRowsError: D1 is down"))).toBe(true);
      }),
    );
  });

  it.effect.each<readonly [string, string]>([
    ["cut short", '{"device_auth_id":"PLANTED0corrupt0device0q3"'],
    [
      "short of a field",
      '{"device_auth_id":"PLANTED0corrupt0device0q3","user_code":"C","interval_secs":5}',
    ],
  ])("a device sign-in that does not parse, %s: 500, logged without its JSON", ([, row]) => {
    const { a, run } = signedIn();
    return run(
      Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.setWithHint(
          Scope.installation(1),
          CHATGPT_DEVICE_LOGIN,
          Redacted.make(row),
          "c",
        );
        const res = yield* a.fetch(req("GET", "/api/w/1/settings", { headers: user }));
        expect([res.status, res.text]).toEqual([500, "internal error"]);
        expect(a.logs.some((l) => l.includes("BadDeviceLogin"))).toBe(true);
        expect(a.logs.some((l) => l.includes("PLANTED0corrupt"))).toBe(false);
      }),
    );
  });
});

describe("GitHub's rate limit, met in a caller's check", () => {
  it.effect("is 503, with Retry-After counted from the request's instant", () => {
    const resetSecs = T0_SECS + 120;
    const limited = (call: Call): Scripted =>
      call.path === "/repos/o/r"
        ? [
            403,
            `x-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${resetSecs}\r\n`,
            '{"message":"API rate limit exceeded"}',
          ]
        : github(call);
    const a = app({ github: limited });
    return a.run(
      Effect.gen(function* () {
        const res = yield* a.fetch(
          req("GET", "/api/w/1/repos/o/r/config", { headers: headersOf("token") }),
        );
        expect(res.status).toBe(503);
        expect(res.headers["retry-after"]).toBe("120");
      }),
    );
  });
});

describe("the clock", () => {
  it("a fixed clock's nanoseconds are its instant's; its monotonic time and sleeps pass through", () => {
    let monotonic = 7n;
    const under = {
      currentTimeMillisUnsafe: () => 1,
      currentTimeMillis: Effect.succeed(1),
      currentTimeNanosUnsafe: () => 1n,
      currentTimeNanos: Effect.succeed(1n),
      monotonicTimeNanosUnsafe: () => monotonic,
      monotonicTimeNanos: Effect.sync(() => monotonic),
      sleep: () => Effect.succeed("slept" as never),
    } as Clock.Clock;
    const fixed = fixedAt(1_000, under);
    expect(fixed.currentTimeMillisUnsafe()).toBe(1_000);
    expect(fixed.currentTimeNanosUnsafe()).toBe(1_000_000_000n);
    expect(Effect.runSync(fixed.currentTimeNanos)).toBe(1_000_000_000n);
    monotonic = 42n;
    expect(fixed.monotonicTimeNanosUnsafe()).toBe(42n);
    expect(Effect.runSync(fixed.monotonicTimeNanos)).toBe(42n);
    expect(Effect.runSync(fixed.sleep(Duration.seconds(1)))).toBe("slept");
  });

  it.effect("a session's check claims it at the instant the request read it at", () => {
    const claims: Array<number> = [];
    const reads: Array<number> = [];
    let clock: TestClock.TestClock | undefined;
    const a = app({
      sessions: (s) => ({
        ...s,
        session: (h, now) =>
          Effect.andThen(
            Effect.sync(() => reads.push(now)),
            Effect.andThen(clock?.adjust("1 minute") ?? Effect.void, s.session(h, now)),
          ),
        claimCheck: (h, now, until) =>
          Effect.andThen(
            Effect.sync(() => claims.push(now)),
            s.claimCheck(h, now, until),
          ),
      }),
    });
    return a.run(
      Effect.gen(function* () {
        clock = yield* testClock;
        // Due its hourly check, with a token that lives past the next.
        yield* session(TOKENS.user, {
          checkedAt: T0 - 2 * HOUR,
          github: userToken(`ghu_${TOKENS.user}`, T0_SECS + 4 * 3600),
        });
        const res = yield* a.fetch(req("GET", "/api/session", { headers: user }));
        expect(res.status).toBe(200);
        expect(claims).toEqual([T0]);
      }),
    );
  });

  it.effect("the caller's check and the route's write share the request's instant", () => {
    let clock: TestClock.TestClock | undefined;
    const { a, run } = signedIn({
      sessions: (s) => ({
        ...s,
        // Time passes after the caller's session is read, before the route runs.
        session: (h, now) =>
          Effect.andThen(s.session(h, now), (found) =>
            Effect.as(clock?.adjust("1 minute") ?? Effect.void, found),
          ),
      }),
    });
    return run(
      Effect.gen(function* () {
        clock = yield* testClock;
        const res = yield* a.fetch(
          req("PUT", "/api/w/1/settings/api-keys/anthropic", {
            headers: { ...user, "content-type": "application/json" },
            body: '{"value":"sk-k"}',
          }),
        );
        expect(JSON.parse(res.text).api_keys[0].key.updated_at).toBe(new Date(T0).toISOString());
      }),
    );
  });
});

describe("the OAuth metadata", () => {
  it.effect("names where the MCP server's tokens come from, byte for byte", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        const expected =
          '{"authorization_servers":["http://localhost:8080"],"bearer_methods_supported":["header"],"resource":"http://localhost:8080/mcp"}';
        for (const path of [
          "/.well-known/oauth-protected-resource",
          "/.well-known/oauth-protected-resource/mcp",
        ]) {
          const res = yield* a.fetch(req("GET", path));
          expect([path, res.status, res.text, res.headers["content-type"]]).toEqual([
            path,
            200,
            expected,
            "application/json",
          ]);
        }
      }),
    );
  });
});

describe("the ChatGPT sign-in's view", () => {
  it.effect("shows its interval as the Rust's `as u32` does, past 2^32", () => {
    const { a, run } = signedIn();
    return run(
      Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.setWithHint(
          Scope.installation(1),
          CHATGPT_DEVICE_LOGIN,
          Redacted.make(JSON.stringify({ ...DEVICE, interval_secs: 4_294_967_301 })),
          DEVICE.user_code,
        );
        const res = yield* a.fetch(req("GET", "/api/w/1/settings", { headers: user }));
        expect(JSON.parse(res.text).chatgpt.sign_in.interval_secs).toBe(5);
      }),
    );
  });
});

describe("a key set by a caller the workspace refuses", () => {
  it.effect("never reaches the provider", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session(TOKENS.other, { installations: [2] });
        for (const headers of [headersOf("other"), headersOf("token"), {}]) {
          const res = yield* a.fetch(
            req("PUT", "/api/w/1/settings/api-keys/anthropic", {
              headers: { ...headers, "content-type": "application/json" },
              body: '{"value":"sk-k"}',
            }),
          );
          expect(res.status).toBeGreaterThanOrEqual(400);
        }
        expect(a.asked).toEqual([]);
      }),
    );
  });
});

describe("the repo defaults' per-task models", () => {
  it.effect("keep each task's model, trimmed", () => {
    const { a, run } = signedIn();
    return run(
      Effect.gen(function* () {
        const res = yield* a.fetch(
          req("PUT", "/api/w/1/settings/repo-defaults", {
            headers: { ...user, "content-type": "application/json" },
            body: JSON.stringify({
              label: "mergeloop",
              batch_size: 2,
              provider: "anthropic",
              model: "m",
              effort: "low",
              fix_ci: true,
              fix_ci_attempts: 1,
              overrides: {
                rebase: { provider: "openai", model: " gpt-6-astra " },
                fix: { provider: "anthropic", model: " claude-haiku-5-5 " },
              },
            }),
          }),
        );
        expect(JSON.parse(res.text).defaults.overrides).toEqual({
          rebase: { provider: "openai", model: "gpt-6-astra" },
          fix: { provider: "anthropic", model: "claude-haiku-5-5" },
          review: null,
        });
      }),
    );
  });
});

describe("the review track record's bands", () => {
  const facts = (findings: ReadonlyArray<{ id: string; confidence: number }>) =>
    Effect.gen(function* () {
      const workspaces = yield* Workspaces;
      yield* workspaces.setEnabled(
        1,
        { repoId: 10, name: Option.getOrThrow(RepoName.parse("o/r")) },
        Option.some(true),
        T0,
      );
      const projection = yield* Projection;
      yield* projection.apply([
        {
          _tag: "Review",
          installationId: 1,
          repoId: 10,
          reviewId: 1,
          number: 1,
          status: "approved",
          answered: false,
          waitedSecs: Option.none(),
          findings: findings.map((f) => ({
            id: f.id,
            kind: "security",
            confidence: f.confidence,
            lean: "fine" as const,
            asked: false,
            sentBack: false,
            withdrawn: false,
            outcome: null,
          })),
          answers: {},
          createdAt: T0 - MIN,
          version: 1,
        },
      ]);
    });

  it.effect(
    "hold a confidence under 50% with 50%, and a finding no one answered as unanswered",
    () => {
      const { a, run } = signedIn();
      return run(
        Effect.gen(function* () {
          // `constructor` is a name every object has by its prototype, never an answer.
          yield* facts([
            { id: "low", confidence: 30 },
            { id: "constructor", confidence: 30 },
          ]);
          const res = yield* a.fetch(req("GET", "/api/w/1/settings/review", { headers: user }));
          expect(JSON.parse(res.text).history[0].bands[0]).toEqual({
            from: 50,
            findings: 2,
            changes: 0,
            answered: 0,
            overruled: 0,
          });
        }),
      );
    },
  );
});
