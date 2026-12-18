// The three routes that call a model provider, over `ModelProviders.layer` and the fake
// providers: what a cut, a repeat, two tabs and a client gone leave (`settings.ts`'s "The routes
// that call a provider, cut and repeated"), and that the walk's logs hold no secret sent to one.
import { describe, it } from "@effect/vitest";
import { CHATGPT_DEVICE_LOGIN, CHATGPT_LOGIN, Scope, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { tokensOf } from "./fakeProviders.ts";
import { headersOf } from "./routes.ts";
import { app, DEVICE, req, T0_SECS } from "./support.ts";
import { PROVIDER_CUT, providerCuts, seed, walkIn } from "./walk.ts";

const poll = () => req("POST", "/api/w/1/settings/chatgpt/poll", { headers: headersOf("user") });

/** Workspace 1's sign-in, its code good until `expiresAt`. */
const startedAt = (expiresAt: number) =>
  Effect.flatMap(Vault, (vault) =>
    vault.setWithHint(
      Scope.installation(1),
      CHATGPT_DEVICE_LOGIN,
      Redacted.make(JSON.stringify({ ...DEVICE, expires_at: expiresAt })),
      DEVICE.user_code,
    ),
  );

/** Workspace 1's sign-in, started at the walk's instant, as OpenAI's device codes are. */
const startedNow = startedAt(T0_SECS + 900);

/** Turns of the real event loop, the clock still, until `done`: the vault's crypto is real. */
const until = (done: () => boolean) =>
  Effect.promise(async () => {
    for (let i = 0; i < 1000 && !done(); i++) await new Promise((r) => setTimeout(r, 1));
  });

describe("4. the routes that call a provider, cut between any two calls", () => {
  it.effect("leave, once sent again, one login or a clear 'sign in again'; never two", () =>
    Effect.gen(function* () {
      const { tried, found, lost } = yield* providerCuts();
      expect(found).toEqual([]);
      // The one window: OpenAI issued the tokens, and the Worker stopped before it wrote them.
      expect(lost).toEqual([
        `settings.pollChatgptLogin/done: setWithHintReplacing ${CHATGPT_LOGIN}`,
        `settings.pollChatgptLogin/signedIn: setWithHintReplacing ${CHATGPT_LOGIN}`,
      ]);
      expect(tried).toBeGreaterThan(PROVIDER_CUT.length * 4);
    }),
  );
});

describe("4. two tabs, a client gone", () => {
  /**
   * The vault as both polls write to it: what each write of the login or of the sign-in did, in
   * order; and `held`'s write kept back until the other's has gone in, so the order is the test's,
   * not the event loop's.
   */
  const ordered = (held: string) => {
    const writes: Array<string> = [];
    let other: () => void = () => {};
    const otherIn = new Promise<void>((done) => (other = done));
    const vault = (v: Vault["Service"]): Vault["Service"] => ({
      ...v,
      setWithHintReplacing: (scope, name, value, hint, replaced) => {
        const write = Effect.tap(v.setWithHintReplacing(scope, name, value, hint, replaced), (ok) =>
          Effect.sync(() => {
            writes.push(`${name} ${ok ? "wrote" : "missed"}`);
            if (name !== held) other();
          }),
        );
        return name === held
          ? Effect.andThen(
              Effect.promise(() => otherIn),
              write,
            )
          : write;
      },
    });
    return { writes, vault };
  };

  // The login goes in only in place of the sign-in as its poll read it (a compare-and-set): where
  // the other tab's refusal ended that sign-in first, the write misses, is made again over the
  // sign-in as it is now, and goes in; where the login went in first, the refusal's write misses
  // and is not made again. Either way one write of the login lands.
  for (const [order, held, written] of [
    [
      "the refusal first",
      CHATGPT_LOGIN,
      [`${CHATGPT_DEVICE_LOGIN} wrote`, `${CHATGPT_LOGIN} missed`, `${CHATGPT_LOGIN} wrote`],
    ],
    [
      "the login first",
      CHATGPT_DEVICE_LOGIN,
      [`${CHATGPT_LOGIN} wrote`, `${CHATGPT_DEVICE_LOGIN} missed`],
    ],
  ] as const)
    it.effect(`two polls at once: one token set, the login written once: ${order}`, () => {
      const o = ordered(held);
      const a = app({
        realProviders: { signIn: "entered", modes: { "auth.openai.com": "slow" } },
        vault: o.vault,
      });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* startedNow;
          const both = yield* Effect.forkChild(
            Effect.all([a.fetch(poll()), a.fetch(poll())], { concurrency: 2 }),
          );
          // Both ask for the code before either is answered.
          yield* until(() => a.providers?.sent.length === 2);
          expect(a.providers?.sent.length).toBe(2);
          for (let i = 0; i < 5; i++) {
            yield* TestClock.adjust("1 second");
            yield* until(() => both.pollUnsafe() !== undefined);
          }
          const answers = yield* Fiber.join(both);
          expect(a.providers?.issued).toBe(1);
          // One exchange is refused, the code spent: its tab is told so, and ends the sign-in
          // without removing it. The other tab's login goes in in place of that sign-in.
          expect(answers.map((x) => x.status).sort()).toEqual([200, 422]);
          expect(o.writes).toEqual(written);
          const view = yield* a.fetch(
            req("GET", "/api/w/1/settings", { headers: headersOf("user") }),
          );
          expect(JSON.parse(view.text).chatgpt.login?.hint ?? null).toBe("ada@example.com");
          const vault = yield* Vault;
          expect(
            Option.isNone(yield* vault.status(Scope.installation(1), CHATGPT_DEVICE_LOGIN)),
          ).toBe(true);
        }),
      );
    });

  it.effect("a client gone during the exchange: the tokens OpenAI issued are still stored", () => {
    const a = app({ realProviders: { signIn: "entered", exchange: "slow" } });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const fiber = yield* Effect.forkChild(a.fetch(poll()));
        // The exchange is sent, and OpenAI takes its time to answer: the client goes.
        yield* until(() => a.providers?.sent.length === 2);
        expect(a.providers?.issued).toBe(0);
        const gone = yield* Effect.forkChild(Fiber.interrupt(fiber));
        yield* TestClock.adjust("1 second");
        yield* until(() => gone.pollUnsafe() !== undefined);
        yield* Fiber.join(gone);
        expect(a.providers?.issued).toBe(1);
        const vault = yield* Vault;
        const login = yield* vault.get(Scope.installation(1), CHATGPT_LOGIN);
        expect(
          Option.map(login, (l) => Redacted.value(l.value).includes(tokensOf(1).refresh_token)),
        ).toEqual(Option.some(true));
      }),
    );
  });
});

describe("5. polling is bounded: one ask a poll, expiry first", () => {
  it.effect("each poll asks once and writes nothing; the dashboard keeps the interval", () => {
    const a = app({ realProviders: {} });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const from = a.vaultCalls.length;
        for (let i = 0; i < 3; i++) expect((yield* a.fetch(poll())).status).toBe(200);
        expect(a.providers?.sent.length).toBe(3);
        expect(
          // "open" is the owner rule reading the caller's own token to ask GitHub; it writes nothing.
          a.vaultCalls
            .slice(from)
            .filter((c) => !c.startsWith("get") && !c.startsWith("status") && c !== "open"),
        ).toEqual([]);
      }),
    );
  });

  it.effect("at the very second the code expires: kept, not shown, 422, nothing asked", () => {
    const a = app({ realProviders: {} });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* startedAt(T0_SECS + 1);
        expect((yield* a.fetch(poll())).status).toBe(200);
        yield* TestClock.adjust("1 second");
        const answer = yield* a.fetch(poll());
        expect([answer.status, answer.text]).toEqual([422, "the code expired: sign in again"]);
        expect(a.providers?.sent.length).toBe(1);
        const vault = yield* Vault;
        expect(
          Option.isSome(yield* vault.status(Scope.installation(1), CHATGPT_DEVICE_LOGIN)),
        ).toBe(true);
        const view = yield* a.fetch(
          req("GET", "/api/w/1/settings", { headers: headersOf("user") }),
        );
        expect(JSON.parse(view.text).chatgpt.sign_in).toBeNull();
      }),
    );
  });
});

describe("2. no log line holds a secret sent to a provider or issued by one", () => {
  it.effect("over the walk", () =>
    Effect.gen(function* () {
      const { steps, logs } = yield* walkIn({});
      const secrets = [
        ...steps.flatMap((s) =>
          s.providers.flatMap((p) => [p.headers["x-api-key"], p.headers.authorization, p.body]),
        ),
        tokensOf(1).refresh_token,
        tokensOf(1).access_token,
        "dev_PLANTED",
        "ac_PLANTED",
        "cv_PLANTED",
      ].filter((x): x is string => x !== undefined && x.length >= 6);
      expect(secrets.length).toBeGreaterThan(10);
      expect(logs.length).toBeGreaterThan(0);
      expect(logs.filter((l) => secrets.some((x) => l.includes(x)))).toEqual([]);
    }),
  );
});

describe("3. a key no provider could have issued is refused as ours", () => {
  it.effect(
    "too long, or a character no header holds: 422 unsent, saying so, no provider blamed",
    () => {
      const a = app({ realProviders: {} });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const put = (value: string) =>
            a.fetch(
              req("PUT", "/api/w/1/settings/api-keys/anthropic", {
                headers: { ...headersOf("user"), "content-type": "application/json" },
                body: JSON.stringify({ value }),
              }),
            );
          const long = yield* put(`sk-${"a".repeat(4094)}`);
          expect([long.status, long.text]).toEqual([
            422,
            "the key is longer than 4096 characters, more than any API key has",
          ]);
          const odd = yield* put("sk-ünicode");
          expect([odd.status, odd.text]).toEqual([422, "the key holds a character no API key has"]);
          expect(a.providers?.sent).toEqual([]);
          expect((yield* put(`sk-${"a".repeat(4093)}`)).status).toBe(200);
        }),
      );
    },
  );
});
