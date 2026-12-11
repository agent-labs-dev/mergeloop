// The settings routes against `api.rs` and `review.rs`: their answers' bytes, their refusals, one
// write a call, what a cut between two writes leaves, and the request's one clock.
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import {
  apiKeySecret,
  CHATGPT_DEVICE_LOGIN,
  CHATGPT_LOGIN,
  Scope,
  SecretRowsError,
  Vault,
  type VaultShape,
} from "@mergeloop/vault";
import { Projection, Workspaces } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type { TestClock } from "effect/testing";
import { expect } from "vitest";
import { ModelProviders } from "../src/index.ts";
import { headersOf, TOKENS } from "./routes.ts";
import { type AppOptions, app, DEVICE, req, SECRETS, session, T0, userToken } from "./support.ts";

const ISO_T0 = new Date(T0).toISOString();
const HOUR = 60 * 60 * 1000;
const HOUR_LATER = "PLANTED0later0session0token0h8";
const user = headersOf("user");

const call = (a: ReturnType<typeof app>, method: string, path: string, body?: unknown) =>
  a.fetch(
    req(method, path, {
      headers: { ...user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );

const ANTHROPIC = {
  id: "anthropic",
  name: "Anthropic",
  models: [
    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { id: "claude-fable-5-1", name: "Claude Fable 5.1" },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
  ],
};
const OPENAI = {
  id: "openai",
  name: "OpenAI",
  models: [
    { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
    { id: "gpt-6-astra", name: "GPT-6 Astra" },
    { id: "gpt-6.1-terra", name: "GPT-6.1 Terra" },
    { id: "gpt-6-luna", name: "GPT-6 Luna" },
  ],
};

/** A world with the user signed in, and what its stores were asked to write. */
const world = (options: AppOptions = {}) => {
  const writes: Array<string> = [];
  const countVault = (v: VaultShape): VaultShape => ({
    ...v,
    set: (s, n, x) =>
      Effect.andThen(
        Effect.sync(() => writes.push(`set ${n}`)),
        v.set(s, n, x),
      ),
    setWithHint: (s, n, x, h) =>
      Effect.andThen(
        Effect.sync(() => writes.push(`set ${n}`)),
        v.setWithHint(s, n, x, h),
      ),
    setIfAbsent: (s, n, x) =>
      Effect.andThen(
        Effect.sync(() => writes.push(`set ${n}`)),
        v.setIfAbsent(s, n, x),
      ),
    delete: (s, n) =>
      Effect.andThen(
        Effect.sync(() => writes.push(`delete ${n}`)),
        v.delete(s, n),
      ),
    deleteIf: (s, n, version) =>
      Effect.andThen(
        Effect.sync(() => writes.push(`delete ${n} as read`)),
        v.deleteIf(s, n, version),
      ),
    setWithHintReplacing: (s, n, x, h, replaced) =>
      Effect.andThen(
        Effect.sync(() => writes.push(`set ${n} in place of ${replaced.name}`)),
        v.setWithHintReplacing(s, n, x, h, replaced),
      ),
  });
  const a = app({
    vault: options.vault ? (v) => countVault(options.vault?.(v) ?? v) : countVault,
    settings: (s) => ({
      ...s,
      set: (id, kind, x, now) =>
        Effect.andThen(
          Effect.sync(() => writes.push(`settings ${kind}`)),
          s.set(id, kind, x, now),
        ),
    }),
    ...Object.fromEntries(Object.entries(options).filter(([k]) => k !== "vault")),
  });
  const run = <A, E, R>(self: Effect.Effect<A, E, R>) =>
    a.run(Effect.andThen(session(TOKENS.user), self) as Effect.Effect<A, E, never>);
  return { a, writes, run };
};

const status = (scope: number, name: string) =>
  Effect.flatMap(Vault, (v) => v.status(Scope.installation(scope), name));

describe("the settings view", () => {
  it.effect("says which keys are set, by hint and time, byte for byte as serde writes it", () => {
    const { a, run } = world();
    return run(
      Effect.gen(function* () {
        const set = yield* call(a, "PUT", "/api/w/1/settings/api-keys/anthropic", {
          value: `  ${SECRETS.anthropicKey}  `,
        });
        expect(set.status).toBe(200);
        expect(set.headers["content-type"]).toBe("application/json");
        const expected = JSON.stringify({
          api_keys: [
            {
              provider: ANTHROPIC,
              key: { hint: SECRETS.anthropicKey.slice(-4), updated_at: ISO_T0 },
            },
            { provider: OPENAI, key: null },
          ],
          chatgpt: { login: null, sign_in: null },
        });
        expect(set.text).toBe(expected);
        expect((yield* call(a, "GET", "/api/w/1/settings")).text).toBe(expected);
      }),
    );
  });

  it.effect(
    "shows a ChatGPT sign-in under way by its code and page, and a login by its hint",
    () => {
      const { a, run } = world({ providers: { poll: () => "pending" } });
      return run(
        Effect.gen(function* () {
          const started = yield* call(a, "POST", "/api/w/1/settings/chatgpt");
          expect(JSON.parse(started.text).chatgpt).toEqual({
            login: null,
            sign_in: {
              user_code: "ABCD-1234",
              verification_url: DEVICE.verification_url,
              interval_secs: 5,
            },
          });
          expect(started.text).toContain('"sign_in":{"user_code":"ABCD-1234","verification_url"');
        }),
      );
    },
  );
});

describe("the settings refusals, as the Rust's", () => {
  it.effect(
    "a key that is empty, a provider there is none of, one the provider refuses or cannot be asked",
    () => {
      const { a, writes, run } = world({
        providers: {
          key: (k) =>
            k === "bad"
              ? { invalid: "invalid x-api-key" }
              : k === "down"
                ? { failed: "could not reach the Anthropic API" }
                : "valid",
        },
      });
      return run(
        Effect.gen(function* () {
          const put = (provider: string, value: string) =>
            call(a, "PUT", `/api/w/1/settings/api-keys/${provider}`, { value });
          const answers = [
            yield* put("anthropic", " \t "),
            yield* put("nope", "k"),
            yield* put("openrouter", "k"),
            yield* put("anthropic", "bad"),
            yield* put("anthropic", "down"),
          ].map((r) => [r.status, r.text]);
          expect(answers).toEqual([
            [400, "the key is empty"],
            [404, 'no provider "nope"'],
            [404, 'no provider "openrouter"'],
            [422, "Anthropic rejected the key: invalid x-api-key"],
            [502, "could not reach the Anthropic API"],
          ]);
          const del = yield* call(a, "DELETE", "/api/w/1/settings/api-keys/nope");
          expect([del.status, del.text]).toEqual([404, 'no provider "nope"']);
          expect(writes).toEqual([]);
          expect(yield* status(1, apiKeySecret("anthropic"))).toEqual(Option.none());
        }),
      );
    },
  );

  it.effect(
    "a poll with no sign-in under way is 409; a poll OpenAI refuses ends the sign-in, kept as expired, 422",
    () => {
      const { a, writes, run } = world({
        providers: { poll: () => ({ failed: "the code expired" }) },
      });
      return run(
        Effect.gen(function* () {
          const none = yield* call(a, "POST", "/api/w/1/settings/chatgpt/poll");
          expect([none.status, none.text]).toEqual([
            409,
            "no ChatGPT sign-in to finish: start one",
          ]);
          yield* call(a, "POST", "/api/w/1/settings/chatgpt");
          const refused = yield* call(a, "POST", "/api/w/1/settings/chatgpt/poll");
          expect([refused.status, refused.text]).toEqual([422, "the code expired"]);
          expect(writes).toEqual([
            `set ${CHATGPT_DEVICE_LOGIN}`,
            `set ${CHATGPT_DEVICE_LOGIN} in place of ${CHATGPT_DEVICE_LOGIN}`,
          ]);
          expect(Option.isSome(yield* status(1, CHATGPT_DEVICE_LOGIN))).toBe(true);
          const view = yield* call(a, "GET", "/api/w/1/settings");
          expect(JSON.parse(view.text).chatgpt.sign_in).toBeNull();
        }),
      );
    },
  );

  it.effect("a sign-in OpenAI cannot start is 502, and keeps nothing", () => {
    const { a, writes, run } = world({
      providers: { start: () => ({ failed: "OpenAI is down" }) },
    });
    return run(
      Effect.gen(function* () {
        const res = yield* call(a, "POST", "/api/w/1/settings/chatgpt");
        expect([res.status, res.text]).toEqual([502, "OpenAI is down"]);
        expect(writes).toEqual([]);
      }),
    );
  });

  it.effect(
    "defaults a queue cannot run on are 422, with the check's reason, and saved trimmed",
    () => {
      const { a, writes, run } = world();
      return run(
        Effect.gen(function* () {
          const base = {
            label: "mergeloop",
            batch_size: 4,
            provider: "anthropic",
            model: "m",
            effort: "high",
            fix_ci: true,
            fix_ci_attempts: 2,
          };
          const zero = yield* call(a, "PUT", "/api/w/1/settings/repo-defaults", {
            ...base,
            batch_size: 0,
          });
          expect([zero.status, zero.text]).toEqual([
            422,
            "batch_size: 0 merges nothing; 1 is one PR at a time",
          ]);
          const effort = yield* call(a, "PUT", "/api/w/1/settings/repo-defaults", {
            ...base,
            effort: "huge",
          });
          expect([effort.status, effort.text]).toEqual([
            422,
            'agent.effort: "huge" is not one of low, medium, high, xhigh, max',
          ]);
          expect(writes).toEqual([]);
          const saved = yield* call(a, "PUT", "/api/w/1/settings/repo-defaults", {
            ...base,
            label: " queue ",
            model: " opus ",
            overrides: { review: { provider: "openai", model: " gpt-6-luna " } },
          });
          expect(saved.text).toBe(
            JSON.stringify({
              defaults: {
                label: "queue",
                batch_size: 4,
                provider: "anthropic",
                model: "opus",
                effort: "high",
                overrides: {
                  rebase: null,
                  fix: null,
                  review: { provider: "openai", model: "gpt-6-luna" },
                },
                fix_ci: true,
                fix_ci_attempts: 2,
              },
              efforts: ["low", "medium", "high", "xhigh", "max"],
              providers: [ANTHROPIC, OPENAI],
            }),
          );
          expect(writes).toEqual(["settings repo_defaults"]);
        }),
      );
    },
  );

  it.effect(
    "a workspace id past what a number holds is no one's: a user's 404, a token's 403",
    () => {
      const { a, run } = world();
      return run(
        Effect.gen(function* () {
          // `u64::MAX`: a path Rust takes, past what a number holds.
          const path = "/api/w/18446744073709551615/settings";
          const asUser = yield* a.fetch(req("GET", path, { headers: user }));
          expect([asUser.status, asUser.text]).toEqual([404, "no such workspace"]);
          const asToken = yield* a.fetch(req("GET", path, { headers: headersOf("token") }));
          expect(asToken.status).toBe(403);
        }),
      );
    },
  );
});

describe("the review settings", () => {
  it.effect("a PUT sets what it names over the defaults, keeps what it leaves out as saved", () => {
    const { a, writes, run } = world();
    return run(
      Effect.gen(function* () {
        const first = yield* call(a, "PUT", "/api/w/1/settings/review", {
          enabled: false,
          bars: [{ kind: "security", bar: 90 }],
          require_resolved: false,
          depth: "deep",
        });
        expect(first.status).toBe(200);
        // Unset keeps what is saved; a kind left out is its default; the last of a kind given
        // twice stands, as the Rust's `BTreeMap` collects them.
        const second = yield* call(a, "PUT", "/api/w/1/settings/review", {
          enabled: true,
          bars: [
            { kind: "other", bar: 60 },
            { kind: "other", bar: "always_ask" },
          ],
          require_resolved: null,
        });
        const bands = Array.from({ length: 10 }, (_, i) => ({
          from: 50 + 5 * i,
          findings: 0,
          changes: 0,
          answered: 0,
          overruled: 0,
        }));
        const defaults = [
          { kind: "security", bar: 60 },
          { kind: "migrations", bar: "always_ask" },
          { kind: "dependencies", bar: 70 },
          { kind: "public_api", bar: 70 },
          { kind: "other", bar: 80 },
        ];
        expect(second.text).toBe(
          JSON.stringify({
            enabled: true,
            bars: [...defaults.slice(0, 4), { kind: "other", bar: "always_ask" }],
            require_resolved: false,
            depth: "deep",
            defaults,
            history: ["security", "migrations", "dependencies", "public_api", "other"].map(
              (kind) => ({ kind, bands }),
            ),
            days: 90,
          }),
        );
        expect(writes).toEqual(["settings review", "settings review"]);
      }),
    );
  });
});

describe("the review track record", () => {
  it.effect("counts every review of the 90 days, past one page of them, and no older one", () => {
    const { a, run } = world();
    return run(
      Effect.gen(function* () {
        const workspaces = yield* Workspaces;
        yield* workspaces.setEnabled(
          1,
          { repoId: 10, name: Option.getOrThrow(RepoName.parse("o/r")) },
          Option.some(true),
          T0,
        );
        const review = (id: number, createdAt: number, lean: "fine" | "change") => ({
          _tag: "Review" as const,
          installationId: 1,
          repoId: 10,
          reviewId: id,
          number: id,
          status: "approved" as const,
          answered: true,
          waitedSecs: Option.none(),
          findings: [
            {
              id: "f",
              kind: "security",
              confidence: 97,
              lean,
              asked: true,
              sentBack: false,
              withdrawn: false,
              outcome: null,
            },
          ],
          answers: { f: "fine" as const },
          createdAt,
          version: 1,
        });
        const projection = yield* Projection;
        // 1,001 reviews in the window, a page and one more; every tenth the human overruled.
        const rows = Array.from({ length: 1001 }, (_, i) =>
          review(i + 1, T0 - HOUR - i, i % 10 === 0 ? "change" : "fine"),
        );
        for (let i = 0; i < rows.length; i += 100) {
          expect((yield* projection.apply(rows.slice(i, i + 100))).refused).toEqual([]);
        }
        // One just past the window.
        yield* projection.apply([review(5000, T0 - 90 * 24 * HOUR, "fine")]);
        const view = JSON.parse((yield* call(a, "GET", "/api/w/1/settings/review")).text);
        expect(view.history[0].bands[9]).toEqual({
          from: 95,
          findings: 1001,
          changes: 101,
          answered: 1001,
          overruled: 101,
        });
      }),
    );
  });
});

describe("a write is one store call, repeatable", () => {
  const ROUTES: ReadonlyArray<readonly [string, string, unknown, ReadonlyArray<string>]> = [
    [
      "PUT",
      "/api/w/1/settings/api-keys/openai",
      { value: SECRETS.openaiKey },
      ["set openai-api-key"],
    ],
    ["DELETE", "/api/w/1/settings/api-keys/openai", undefined, ["delete openai-api-key"]],
    ["POST", "/api/w/1/settings/chatgpt", undefined, [`set ${CHATGPT_DEVICE_LOGIN}`]],
    [
      "PUT",
      "/api/w/1/settings/repo-defaults",
      {
        label: "q",
        batch_size: 2,
        provider: "anthropic",
        model: "m",
        effort: "low",
        fix_ci: false,
        fix_ci_attempts: 1,
      },
      ["settings repo_defaults"],
    ],
    ["PUT", "/api/w/1/settings/review", { enabled: false, bars: [] }, ["settings review"]],
  ];

  it.effect.each(ROUTES)(
    "%s %s: one write, and the same answer twice",
    ([method, path, body, expected]) => {
      const { a, writes, run } = world();
      return run(
        Effect.gen(function* () {
          const once = yield* call(a, method, path, body);
          expect(once.status).toBe(200);
          expect(writes).toEqual(expected);
          const twice = yield* call(a, method, path, body);
          expect(twice.text).toBe(once.text);
          expect(writes).toEqual([...expected, ...expected]);
        }),
      );
    },
  );

  it.effect("the one write of a poll and the two of a removal, as their handlers say", () => {
    const { a, writes, run } = world();
    return run(
      Effect.gen(function* () {
        yield* call(a, "POST", "/api/w/1/settings/chatgpt");
        writes.length = 0;
        expect((yield* call(a, "POST", "/api/w/1/settings/chatgpt/poll")).status).toBe(200);
        expect(writes).toEqual([`set ${CHATGPT_LOGIN} in place of ${CHATGPT_DEVICE_LOGIN}`]);
        writes.length = 0;
        const removed = yield* call(a, "DELETE", "/api/w/1/settings/chatgpt");
        expect(writes).toEqual([`delete ${CHATGPT_DEVICE_LOGIN}`, `delete ${CHATGPT_LOGIN}`]);
        expect((yield* call(a, "DELETE", "/api/w/1/settings/chatgpt")).text).toBe(removed.text);
      }),
    );
  });

  it.effect(
    "a poll whose one write fails stores nothing; the next poll's spent code ends it",
    () => {
      let cut = true;
      let exchanges = 0;
      const { a, run } = world({
        // OpenAI gives the login once; the used code is refused after.
        providers: {
          exchange: () => (++exchanges === 1 ? "done" : { failed: "the code was used" }),
        },
        vault: (v) => ({
          ...v,
          setWithHintReplacing: (s, n, x, h, replaced) =>
            cut
              ? // The request ends here, the tokens issued: as a cut Worker leaves it.
                Effect.fail(new SecretRowsError({ message: "cut", cause: "cut" }))
              : v.setWithHintReplacing(s, n, x, h, replaced),
        }),
      });
      return run(
        Effect.gen(function* () {
          yield* call(a, "POST", "/api/w/1/settings/chatgpt");
          expect((yield* call(a, "POST", "/api/w/1/settings/chatgpt/poll")).status).toBe(500);
          expect(yield* status(1, CHATGPT_LOGIN)).toEqual(Option.none());
          expect(Option.isSome(yield* status(1, CHATGPT_DEVICE_LOGIN))).toBe(true);
          cut = false;
          const next = yield* call(a, "POST", "/api/w/1/settings/chatgpt/poll");
          expect([next.status, next.text]).toEqual([422, "the code was used"]);
          const view = JSON.parse((yield* call(a, "GET", "/api/w/1/settings")).text).chatgpt;
          expect(view).toEqual({ login: null, sign_in: null });
        }),
      );
    },
  );
});

describe("the providers, not ported", () => {
  it.effect(
    "each route that calls out is 501 where it would, after its checks, before any write",
    () => {
      const { a, writes, run } = world({ modelProviders: ModelProviders.notPorted });
      return run(
        Effect.gen(function* () {
          const key = yield* call(a, "PUT", "/api/w/1/settings/api-keys/anthropic", { value: "k" });
          expect(key.status).toBe(501);
          // The checks before the call still answer as the Rust's.
          expect(
            (yield* call(a, "PUT", "/api/w/1/settings/api-keys/anthropic", { value: " " })).status,
          ).toBe(400);
          expect((yield* call(a, "POST", "/api/w/1/settings/chatgpt/poll")).status).toBe(409);
          expect((yield* call(a, "POST", "/api/w/1/settings/chatgpt")).status).toBe(501);
          yield* Effect.flatMap(Vault, (v) =>
            v.setWithHint(
              Scope.installation(1),
              CHATGPT_DEVICE_LOGIN,
              Redacted.make(JSON.stringify(DEVICE)),
              "c",
            ),
          );
          writes.length = 0;
          expect((yield* call(a, "POST", "/api/w/1/settings/chatgpt/poll")).status).toBe(501);
          expect(writes).toEqual([]);
          // What needs no provider still works.
          expect((yield* call(a, "GET", "/api/w/1/settings")).status).toBe(200);
          expect((yield* call(a, "DELETE", "/api/w/1/settings/chatgpt")).status).toBe(200);
        }),
      );
    },
  );
});

describe("one clock a request", () => {
  it.effect("a request that outlasts an hour keeps the instant it began at", () => {
    // The test's clock, as it stands outside any request.
    let clock: TestClock.TestClock | undefined;
    const { a, run } = world({
      providers: { whileChecking: () => clock?.adjust("1 hour") ?? Effect.void },
    });
    return run(
      Effect.gen(function* () {
        clock = yield* Effect.withFiber((f) =>
          Effect.succeed(f.getRef(Clock.Clock) as TestClock.TestClock),
        );
        // The provider answers an hour after the request began: the key is stored as of then.
        const set = yield* call(a, "PUT", "/api/w/1/settings/api-keys/anthropic", {
          value: "sk-k",
        });
        expect(JSON.parse(set.text).api_keys[0].key.updated_at).toBe(ISO_T0);
        expect(yield* Clock.currentTimeMillis).toBe(T0 + 60 * 60 * 1000);
        const stored = yield* status(1, apiKeySecret("anthropic"));
        expect(Option.map(stored, (k) => k.updatedAt)).toEqual(Option.some(ISO_T0));
        // The next request reads the clock afresh.
        const later = HOUR_LATER;
        yield* session(later, {
          checkedAt: T0 + HOUR,
          expiresAt: T0 + 2 * HOUR,
          github: userToken(`ghu_${later}`, null),
        });
        const again = yield* a.fetch(
          req("PUT", "/api/w/1/settings/api-keys/openai", {
            headers: { cookie: `mp_session=${later}`, "content-type": "application/json" },
            body: '{"value":"sk-o"}',
          }),
        );
        expect(JSON.parse(again.text).api_keys[1].key.updated_at).toBe(
          new Date(T0 + HOUR).toISOString(),
        );
      }),
    );
  });

  it("no handler reads the wall clock but through Effect's Clock", () => {
    const dir = new URL("../src/", import.meta.url);
    for (const file of readdirSync(dir)) {
      // Code only: a comment may name what the code does not do.
      const text = readFileSync(new URL(file, dir), "utf8")
        .split("\n")
        .filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l))
        .join("\n");
      expect([file, /Date\.now|new Date\(\)|performance\.now/.test(text)]).toEqual([file, false]);
    }
  });
});
