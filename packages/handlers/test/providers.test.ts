// `ModelProviders.layer`, against the Rust's own code and against a provider that misbehaves:
// each property its header states, by number.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it } from "@effect/vitest";
import type { NotImplemented } from "@mergeloop/api/errors";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Tracer from "effect/Tracer";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import {
  type ChatGptLogin,
  type DeviceLogin,
  HOSTS,
  MAX_KEY_CHARS,
  ModelProviders,
  make,
  type ProviderFailed,
} from "../src/Providers.ts";
import { isSuccess, MAX_BODY, send } from "../src/providerWire.ts";
import { ECHOED_KEY, FakeProviders } from "./fakeProviders.ts";
import { type Case, cases, DEVICE, KEY } from "./fixtures/providers/cases.ts";
import { keys } from "./fixtures/providers/extract.ts";
import { digest } from "./fixtures/providers/inputs.ts";

const HERE = fileURLToPath(new URL("./fixtures/providers/", import.meta.url));
const read = (f: string) => readFileSync(`${HERE}${f}`, "utf8");

interface Recorded {
  readonly name: string;
  readonly requests: ReadonlyArray<{
    readonly method: string;
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly body: string;
  }>;
  readonly result: unknown;
}

const RUST: ReadonlyArray<Recorded> = read("expected.jsonl")
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l) as Recorded);

/** The tests' instant: between the cases' expired sign-in and the others' expiry. */
const NOW_MS = Date.UTC(2026, 11, 8, 12);

/** A client that answers `answers` in turn and keeps each request as it went out. */
const scripted = (answers: Case["answers"]) => {
  const fake = new FakeProviders();
  let next = 0;
  const client = HttpClient.make((request) =>
    Effect.flatMap(fake.client.execute(request), () => {
      const a = answers[next++];
      if (a === undefined) return Effect.die(new Error("a request the Rust did not make"));
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(a.status === 204 ? null : a.body, { status: a.status }),
        ),
      );
    }),
  );
  return { client, sent: fake.sent };
};

/** One poll as the Rust's `poll` is one: whether the code was entered, and if so its exchange. */
const signedIn = (p: ReturnType<typeof make>, device: DeviceLogin) =>
  Effect.flatMap(
    p.pollChatGpt(device),
    (
      polled,
    ): Effect.Effect<
      { _tag: "Pending" } | { _tag: "Done"; login: ChatGptLogin },
      ProviderFailed | NotImplemented
    > =>
      polled._tag === "Pending"
        ? Effect.succeed({ _tag: "Pending" })
        : Effect.map(p.exchangeChatGpt(polled.grant), (login) => ({ _tag: "Done", login })),
  );

/** What ours makes of a case, in the shape the Rust program writes. */
const ours = (c: Case) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const { client, sent } = scripted(c.answers);
    const p = make(client);
    const call = c.call;
    const nowSecs = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const result = yield* Effect.match(
      "check" in call
        ? Effect.map(
            p.checkApiKey(call.check.provider, Redacted.make(call.check.key)),
            (k): unknown => (k._tag === "Valid" ? { valid: true } : { invalid: k.why }),
          )
        : "start" in call
          ? Effect.map(p.startChatGpt, (d): unknown => ({
              device: { ...d, expires_at: d.expires_at - nowSecs },
              expires_in_from: "the start's now",
            }))
          : Effect.map(signedIn(p, call.poll.device as typeof DEVICE), (x): unknown =>
              x._tag === "Pending"
                ? "pending"
                : { login: Redacted.value(x.login.json), hint: x.login.hint },
            ),
      {
        onFailure: (e) => ({ error: e.message }),
        onSuccess: (r) => r,
      },
    );
    return { sent, result };
  });

describe("1. the same requests as the Rust's", () => {
  it("the fixture is the Rust's code and the cases as they are now", () => {
    expect(read("src/keys.rs")).toBe(keys());
    // Else run `fixtures/providers/regenerate.sh`.
    expect(digest()).toBe(read("inputs.sha256"));
    expect(RUST.map((r) => r.name)).toEqual(cases().map((c) => c.name));
  });

  it.effect.each(cases().map((c) => [c.name, c] as const))("%s", ([name, c]) =>
    Effect.gen(function* () {
      const rust = RUST.find((r) => r.name === name);
      if (rust === undefined) return yield* Effect.die(`no Rust answer for ${name}`);
      const { sent, result } = yield* ours(c);
      // What went out: every request, its method, URL, headers and body, as the Rust sent it.
      expect(sent).toEqual(rust.requests);
      if (c.ours === undefined) {
        expect(result).toEqual(rust.result);
      } else {
        expect(result).toEqual(c.ours.result);
        expect(result).not.toEqual(rust.result);
      }
    }),
  );
});

const providers = (fake: FakeProviders) => make(fake.client);

const checked = (
  fake: FakeProviders,
  key: string,
  provider: "anthropic" | "openai" = "anthropic",
) => Effect.result(providers(fake).checkApiKey(provider, Redacted.make(key)));

describe("2. a key or token never leaves", () => {
  it.effect(
    "a provider that echoes the key, in any case or encoding: none of it is passed on",
    () =>
      Effect.gen(function* () {
        const key = "sk-ant-api03-Ab+c/d=E%f";
        const echoes = [
          key,
          key.toUpperCase(),
          encodeURIComponent(key),
          new URLSearchParams([["k", key]]).toString(),
          btoa(key),
          key.slice(0, 5),
          key.split("").reverse().join(""),
        ];
        for (const status of [401, 403, 500, 429]) {
          const client = HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    error: { message: echoes.join(" "), type: echoes[0], code: echoes[1] },
                  }),
                  { status },
                ),
              ),
            ),
          );
          const r = yield* Effect.result(make(client).checkApiKey("anthropic", Redacted.make(key)));
          const said = JSON.stringify(r);
          for (const e of echoes) expect(said).not.toContain(e);
          expect(said).not.toContain("Ab+c");
        }
      }),
  );

  it.effect("what the user is told: the status, and an error code on the list", () =>
    Effect.gen(function* () {
      const fake = new FakeProviders();
      expect(yield* checked(fake, ECHOED_KEY)).toMatchObject({
        success: { _tag: "Invalid", why: "401 Unauthorized" },
      });
      const answers = (body: unknown, status = 401) =>
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status })),
          ),
        );
      const why = (body: unknown, status?: number) =>
        Effect.result(make(answers(body, status)).checkApiKey("openai", Redacted.make(KEY)));
      expect(yield* why({ error: { type: "authentication_error" } })).toMatchObject({
        success: { why: "401 Unauthorized: authentication_error" },
      });
      expect(yield* why({ error: { code: "invalid_api_key", type: "x" } })).toMatchObject({
        success: { why: "401 Unauthorized: invalid_api_key" },
      });
      expect(yield* why({ error: { code: "sk-not-a-code" } })).toMatchObject({
        success: { why: "401 Unauthorized" },
      });
      expect(yield* why({ error: { type: "overloaded_error" } }, 529)).toMatchObject({
        failure: { message: "the OpenAI API answered 529 <unknown status code>: overloaded_error" },
      });
    }),
  );

  it.effect(
    "no span holds a key, a device's id or a token, whatever headers tracing asks for",
    () =>
      Effect.gen(function* () {
        const seen: Array<string> = [];
        const ended: Array<string> = [];
        const ends: Array<unknown> = [];
        const base = yield* Effect.tracer;
        const recording = Tracer.make({
          span(options) {
            const span = base.span(options);
            const attribute = span.attribute.bind(span);
            span.attribute = (k, v) => {
              seen.push(`${options.name} ${k}=${JSON.stringify(v)}`);
              attribute(k, v);
            };
            const end = span.end.bind(span);
            span.end = (time, exit) => {
              ended.push(options.name);
              ends.push(exit);
              end(time, exit);
            };
            return span;
          },
        });
        const fake = new FakeProviders({ signIn: "entered" });
        const p = providers(fake);
        yield* Effect.gen(function* () {
          yield* p.checkApiKey("anthropic", Redacted.make(ECHOED_KEY));
          yield* p.checkApiKey("openai", Redacted.make(ECHOED_KEY));
          yield* signedIn(p, fakeDevice());
          yield* Effect.void.pipe(Effect.withSpan("the caller's own"));
        }).pipe(
          Effect.withTracer(recording),
          Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
        );
        // A span of the caller's own is made, so the tracer is on: none of a provider's request.
        expect(ended).toEqual(["the caller's own"]);
        const secrets = [ECHOED_KEY, "dev_PLANTED", "ac_PLANTED", "cv_PLANTED", "rt_PLANTED"];
        expect(seen.filter((l) => secrets.some((x) => l.includes(x)))).toEqual([]);
        expect(ends.map((e) => String(e))).toEqual([expect.not.stringContaining("PLANTED")]);
      }),
  );

  it.effect(
    "the token exchange's refusal says its OAuth code, and nothing else of the answer",
    () =>
      Effect.gen(function* () {
        const fake = new FakeProviders({ signIn: "entered" });
        fake.exchanged.add("ac_PLANTED0fake0auth0code0v5");
        const polled = yield* Effect.result(signedIn(providers(fake), fakeDevice()));
        expect(polled).toMatchObject({
          _tag: "Failure",
          failure: { message: "OpenAI's sign-in answered 400 Bad Request: invalid_grant" },
        });
      }),
  );

  it.effect("a login's tokens are only in its redacted JSON", () =>
    Effect.gen(function* () {
      const fake = new FakeProviders({ signIn: "entered" });
      const polled = yield* signedIn(providers(fake), fakeDevice());
      if (polled._tag !== "Done") return yield* Effect.die("not done");
      expect(String(polled.login.json)).not.toContain("PLANTED");
      expect(JSON.stringify(polled)).not.toContain("PLANTED");
      expect(Redacted.value(polled.login.json)).toContain("rt_PLANTED0fake0refresh1");
    }),
  );
});

/** The fake's sign-in, far from expiry. */
const fakeDevice = () => ({
  ...DEVICE,
  device_auth_id: "dev_PLANTED0fake0device0id0u3",
  user_code: "WXYZ-9876",
});

describe("3. the provider down is not the provider saying no", () => {
  it.effect.each([
    ["down", "the Anthropic API answered 500 Internal Server Error"],
    ["limited", "the Anthropic API answered 429 Too Many Requests"],
    ["lost", "could not reach the Anthropic API"],
    ["redirect", "the Anthropic API answered 302 Found"],
  ] as const)("%s: a failure, never `Invalid`", ([mode, message]) =>
    Effect.gen(function* () {
      const fake = new FakeProviders({ modes: { "api.anthropic.com": mode } });
      const r = yield* checked(fake, KEY);
      expect(r).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderFailed", message } });
      // A redirect is an answer: nothing is sent where it points.
      expect(fake.sent.map((s) => new URL(s.url).host)).toEqual(["api.anthropic.com"]);
    }),
  );

  it.effect("no answer in 15 seconds: a failure, never `Invalid`", () =>
    Effect.gen(function* () {
      const fake = new FakeProviders({ modes: { "api.openai.com": "hang" } });
      const fiber = yield* Effect.forkChild(checked(fake, KEY, "openai"));
      yield* TestClock.adjust("14 seconds");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toMatchObject({
        _tag: "Failure",
        failure: { message: "could not reach the OpenAI API: no answer within 15s" },
      });
    }),
  );

  it.effect("a 401 and a 403 are the provider saying no; a key no header holds is not sent", () =>
    Effect.gen(function* () {
      const fake = new FakeProviders();
      expect(yield* checked(fake, "sk-the-provider-refuses-this")).toMatchObject({
        success: { _tag: "Invalid" },
      });
      expect(yield* checked(fake, "sk-ünicode")).toMatchObject({
        success: { _tag: "NotAKey", why: "the key holds a character no API key has" },
      });
      expect(fake.sent.length).toBe(1);
    }),
  );

  it.effect("a key no provider issues is refused unsent: too long, or a control character", () =>
    Effect.gen(function* () {
      const fake = new FakeProviders();
      for (const key of [
        "sk-foo\r\nX-Injected: 1",
        "sk-foo\nbar",
        "sk-foo\u0000bar",
        "sk-foo\tbar",
        "sk-foo\u007fbar",
        `sk-${"a".repeat(MAX_KEY_CHARS - 2)}`,
        `sk-${"a".repeat(512 * 1024)}`,
      ]) {
        expect(yield* checked(fake, key)).toMatchObject({ success: { _tag: "NotAKey" } });
      }
      expect(yield* checked(fake, `sk-${"a".repeat(MAX_KEY_CHARS - 2)}`)).toMatchObject({
        success: { why: "the key is longer than 4096 characters, more than any API key has" },
      });
      expect(fake.sent).toEqual([]);
      // The longest it takes, and a space, as reqwest sends one.
      for (const key of [`sk-${"a".repeat(MAX_KEY_CHARS - 3)}`, "sk-foo bar"]) {
        expect(yield* checked(fake, key)).toMatchObject({ success: { _tag: "Valid" } });
      }
      expect(fake.sent.map((s) => s.headers["x-api-key"])).toEqual([
        `sk-${"a".repeat(MAX_KEY_CHARS - 3)}`,
        "sk-foo bar",
      ]);
    }),
  );

  it("success is 2xx alone", () => {
    expect([100, 199, 200, 299, 300, 304].map(isSuccess)).toEqual([
      false,
      false,
      true,
      true,
      false,
      false,
    ]);
  });

  it.effect("a body of the cap exactly is read", () =>
    Effect.gen(function* () {
      const head = '{"error":{"type":"authentication_error","pad":"';
      const body = `${head}${"x".repeat(MAX_BODY - head.length - 3)}"}}`;
      expect(new TextEncoder().encode(body).length).toBe(MAX_BODY);
      const client = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status: 401 }))),
      );
      const r = yield* make(client).checkApiKey("anthropic", Redacted.make(KEY));
      expect(r).toEqual({ _tag: "Invalid", why: "401 Unauthorized: authentication_error" });
    }),
  );

  it.effect("a body past the cap reads as one that does not parse", () =>
    Effect.gen(function* () {
      const big = JSON.stringify({
        error: { type: "authentication_error", message: "x".repeat(MAX_BODY) },
      });
      const client = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(big, { status: 401 }))),
      );
      const r = yield* make(client).checkApiKey("anthropic", Redacted.make(KEY));
      expect(r).toEqual({ _tag: "Invalid", why: "401 Unauthorized" });
    }),
  );

  it.effect("a body not UTF-8 reads as one that does not parse", () =>
    Effect.gen(function* () {
      const head = new TextEncoder().encode('{"error":{"type":"authentication_error","m":"');
      const tail = new TextEncoder().encode('"}}');
      const body = new Uint8Array([...head, 0xff, ...tail]);
      const client = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status: 401 }))),
      );
      const r = yield* make(client).checkApiKey("anthropic", Redacted.make(KEY));
      expect(r).toEqual({ _tag: "Invalid", why: "401 Unauthorized" });
    }),
  );
});

describe("4. a poll says whether OpenAI decided anything", () => {
  const poll = (fake: FakeProviders) => Effect.result(signedIn(providers(fake), fakeDevice()));
  it.effect.each([
    ["the code's poll down", { modes: { "auth.openai.com": "down" as const } }, true],
    ["the code's poll lost", { modes: { "auth.openai.com": "lost" as const } }, true],
    ["the exchange down", { signIn: "entered" as const, exchange: "down" as const }, true],
    ["the exchange limited", { signIn: "entered" as const, exchange: "limited" as const }, true],
    ["the exchange's answer lost", { signIn: "entered" as const, exchange: "lost" as const }, true],
    ["denied", { signIn: "denied" as const }, false],
  ] as const)("%s: transient %s", ([, init, transient]) =>
    Effect.gen(function* () {
      const r = yield* poll(new FakeProviders(init));
      expect(r._tag).toBe("Failure");
      if (r._tag === "Failure") {
        expect(r.failure._tag === "ProviderFailed" && r.failure.transient === true).toBe(transient);
      }
    }),
  );

  it.effect("pending, asked to slow down (still pending), done", () =>
    Effect.gen(function* () {
      expect(yield* poll(new FakeProviders())).toMatchObject({ success: { _tag: "Pending" } });
      expect(yield* poll(new FakeProviders({ signIn: "slowDown" }))).toMatchObject({
        success: { _tag: "Pending" },
      });
      expect(yield* poll(new FakeProviders({ signIn: "entered" }))).toMatchObject({
        success: { _tag: "Done" },
      });
    }),
  );
});

describe("5. polling is bounded and honest about time", () => {
  it.effect("an expired sign-in is told so, and nothing is asked", () =>
    Effect.gen(function* () {
      const fake = new FakeProviders({ signIn: "entered" });
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const r = yield* Effect.result(
        providers(fake).pollChatGpt({ ...fakeDevice(), expires_at: now }),
      );
      expect(r).toMatchObject({ failure: { message: "the code expired: sign in again" } });
      expect(fake.sent).toEqual([]);
      const before = yield* providers(fake).pollChatGpt({ ...fakeDevice(), expires_at: now + 1 });
      expect(before._tag).toBe("Entered");
    }),
  );

  it.effect("one poll is at most two requests, each within 15 seconds", () =>
    Effect.gen(function* () {
      const fake = new FakeProviders({ signIn: "entered", exchange: "hang" });
      const fiber = yield* Effect.forkChild(Effect.result(signedIn(providers(fake), fakeDevice())));
      yield* TestClock.adjust("15 seconds");
      expect(yield* Fiber.join(fiber)).toMatchObject({
        failure: {
          message: "could not reach OpenAI's sign-in: no answer within 15s",
          transient: true,
        },
      });
      expect(fake.sent.length).toBe(2);
    }),
  );
});

describe("9. only the hosts it must", () => {
  it("the list, fixed", () => {
    expect(Object.values(HOSTS)).toEqual([
      "https://api.anthropic.com",
      "https://api.openai.com",
      "https://openrouter.ai",
      "https://auth.openai.com",
    ]);
  });

  it.effect("every request of every case goes to a host of the list", () =>
    Effect.gen(function* () {
      const origins = new Set<string>();
      for (const c of cases()) {
        const { sent } = yield* ours(c);
        for (const s of sent) origins.add(new URL(s.url).origin);
      }
      expect([...origins].sort()).toEqual(Object.values(HOSTS).sort());
    }),
  );

  it.effect.each([
    ["plain http", "http://api.anthropic.com/v1/models"],
    ["another port", "https://api.anthropic.com:8443/v1/models"],
    ["a trailing dot", "https://api.anthropic.com./v1/models"],
    ["a user and password", "https://attacker:secret@api.anthropic.com/v1/models"],
    ["a user alone", "https://attacker@api.anthropic.com/v1/models"],
    ["a password alone", "https://:hunter2@api.anthropic.com/v1/models"],
    ["a lookalike", "https://api.anthropic.com.example.net/v1/models"],
    ["not a URL", "not-a-valid-url"],
    ["an empty user", "https://@api.anthropic.com/v1/models"],
    ["an empty user and password", "https://:@api.anthropic.com/v1/models"],
    ["a tab and a line break the parser drops", "https://api.\tanthropic.com\n/v1/models"],
    ["a backslash after the host", "https://api.anthropic.com\\@evil.example/v1/models"],
    ["the default port written", "https://api.anthropic.com:443/v1/models"],
    ["the host in capitals", "https://API.ANTHROPIC.COM/v1/models"],
  ] as const)("%s is off the list: it fails, and never reaches the client", ([, url]) =>
    Effect.gen(function* () {
      const fake = new FakeProviders();
      const r = yield* Effect.exit(send(fake.client, HttpClientRequest.get(url)));
      expect(r).toMatchObject({
        _tag: "Failure",
        cause: { reasons: [{ error: { _tag: "Unreached", why: "offList" } }] },
      });
      expect(fake.sent).toEqual([]);
    }),
  );

  it.effect("fetch is told never to follow a redirect", () =>
    Effect.gen(function* () {
      const inits: Array<unknown> = [];
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          inits.push(yield* Effect.serviceOption(FetchHttpClient.RequestInit));
          return HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 }));
        }),
      );
      expect(yield* make(client).checkApiKey("openai", Redacted.make(KEY))).toEqual({
        _tag: "Valid",
      });
      expect(inits).toMatchObject([{ _tag: "Some", value: { redirect: "manual" } }]);
    }),
  );

  it.effect("the layer is the service over the client it is given", () =>
    Effect.gen(function* () {
      const fake = new FakeProviders();
      const p = yield* Effect.provide(
        ModelProviders,
        ModelProviders.layer.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, fake.client))),
      );
      expect(yield* p.checkApiKey("openai", Redacted.make(KEY))).toEqual({ _tag: "Valid" });
      expect(fake.sent.map((s) => s.url)).toEqual(["https://api.openai.com/v1/models"]);
    }),
  );
});

describe("the error codes passed on, each of them", () => {
  // Written out, not read from the sets: a code dropped from a set must fail here.
  it.effect.each([
    "authentication_error",
    "permission_error",
    "billing_error",
    "invalid_request_error",
    "not_found_error",
    "rate_limit_error",
    "api_error",
    "overloaded_error",
    "invalid_api_key",
    "insufficient_quota",
    "rate_limit_exceeded",
    "unsupported_country_region_territory",
  ])("a key check's refusal says %s", (code) =>
    Effect.gen(function* () {
      const { client } = scripted([
        { status: 401, body: JSON.stringify({ error: { type: code } }) },
      ]);
      expect(yield* make(client).checkApiKey("anthropic", Redacted.make(KEY))).toEqual({
        _tag: "Invalid",
        why: `401 Unauthorized: ${code}`,
      });
    }),
  );

  it.effect.each([
    "invalid_request",
    "invalid_client",
    "invalid_grant",
    "unauthorized_client",
    "unsupported_grant_type",
    "invalid_scope",
    "access_denied",
    "expired_token",
    "authorization_pending",
    "slow_down",
    "server_error",
    "temporarily_unavailable",
  ])("an exchange's refusal says %s", (code) =>
    Effect.gen(function* () {
      const { client } = scripted([{ status: 400, body: JSON.stringify({ error: code }) }]);
      const r = yield* Effect.result(
        make(client).exchangeChatGpt({ code: Redacted.make("c"), verifier: Redacted.make("v") }),
      );
      expect(r).toMatchObject({
        failure: { message: `OpenAI's sign-in answered 400 Bad Request: ${code}` },
      });
    }),
  );
});

describe("an interval at the most a number holds exactly", () => {
  it.effect("2^53 - 1 is read, and held to the ceiling; 2^53 is not read", () =>
    Effect.gen(function* () {
      const started = (interval: string) =>
        Effect.map(
          make(
            scripted([
              {
                status: 200,
                body: JSON.stringify({ device_auth_id: "d", user_code: "U", interval }),
              },
            ]).client,
          ).startChatGpt,
          (d) => d.interval_secs,
        );
      expect(yield* started("9007199254740991")).toBe(60);
      expect(yield* started("9007199254740992")).toBe(5);
    }),
  );
});
