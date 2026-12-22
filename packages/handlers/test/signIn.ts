// The ChatGPT sign-in against what else a workspace does meanwhile: a login it already has or
// refreshes, another tab's start, poll or sign-out, a client gone, and what a stored row says.
// Each test is a proof the review of the first port gave (`settings.ts`'s "The routes that call a
// provider"), turned around to say what must hold. `signIn.test.ts` runs them over the real ports;
// `sweeps/fixturesProviders.test.ts` over wrong ones, each of which must fail the tests it names.
import { describe, it } from "@effect/vitest";
import {
  CHATGPT_DEVICE_LOGIN,
  CHATGPT_LOGIN,
  Scope,
  Vault,
  type VaultShape,
} from "@mergeloop/vault";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { headersOf } from "./routes.ts";
import { type AppOptions, app as anApp, DEVICE, LOGIN, req, T0_SECS } from "./support.ts";
import { seed } from "./walk.ts";

const user = headersOf("user");
const poll = () => req("POST", "/api/w/1/settings/chatgpt/poll", { headers: user });
const start = () => req("POST", "/api/w/1/settings/chatgpt", { headers: user });
const signOut = () => req("DELETE", "/api/w/1/settings/chatgpt", { headers: user });
const scope = Scope.installation(1);
const T0 = T0_SECS * 1000;

type App = ReturnType<typeof anApp>;

/** Turns of the real event loop, the clock still, until `done`: the vault's crypto is real. */
const until = (done: () => boolean) =>
  Effect.promise(async () => {
    for (let i = 0; i < 1000 && !done(); i++) await new Promise((r) => setTimeout(r, 1));
  });

/** A sign-in of `user_code`, good for 15 minutes from the walk's instant. */
const signingIn = (user_code: string) =>
  Effect.flatMap(Vault, (vault) =>
    vault.setWithHint(
      scope,
      CHATGPT_DEVICE_LOGIN,
      Redacted.make(JSON.stringify({ ...DEVICE, user_code, expires_at: T0_SECS + 900 })),
      user_code,
    ),
  );

/** The code of the sign-in the vault keeps, if any. */
const keptCode = Effect.flatMap(Vault, (vault) =>
  Effect.map(vault.get(scope, CHATGPT_DEVICE_LOGIN), (read) =>
    Option.map(read, (r) => JSON.parse(Redacted.value(r.value)).user_code as string),
  ),
);

/** A poll stopped as OpenAI is about to answer at `path`, `meanwhile` run, then the poll let go. */
const interleave = <A, E, R>(a: App, path: string, meanwhile: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fake = a.providers;
    if (fake === undefined) throw new Error("no providers");
    const arrived = yield* Deferred.make<void>();
    const proceed = yield* Deferred.make<void>();
    let paused = false;
    fake.beforeAnswer = (s) => {
      if (paused || new URL(s.url).pathname !== path) return Effect.void;
      paused = true;
      return Effect.andThen(Deferred.succeed(arrived, undefined), Deferred.await(proceed));
    };
    const polling = yield* Effect.forkChild(a.fetch(poll()));
    yield* Deferred.await(arrived);
    const other = yield* meanwhile;
    yield* Deferred.succeed(proceed, undefined);
    return { polled: yield* Fiber.join(polling), other };
  });

/**
 * `vault`, `before` run ahead of any write of the login, and `after` once it is done: whichever
 * call writes it, so a port that writes it otherwise is held at the same point.
 */
const beforeLoginWrite = (
  v: VaultShape,
  before: () => Effect.Effect<void>,
  after: () => Effect.Effect<unknown> = () => Effect.void,
): VaultShape => {
  const held = <A, E>(name: string, write: Effect.Effect<A, E>) =>
    name === CHATGPT_LOGIN ? Effect.andThen(before(), Effect.ensuring(write, after())) : write;
  return {
    ...v,
    setWithHint: (s, name, value, hint) => held(name, v.setWithHint(s, name, value, hint)),
    setWithHintReplacing: (s, name, value, hint, replaced) =>
      held(name, v.setWithHintReplacing(s, name, value, hint, replaced)),
  };
};

/** The view's four reads. */
const VIEW_READS = [
  "status anthropic-api-key",
  "status openai-api-key",
  `status ${CHATGPT_LOGIN}`,
  `get ${CHATGPT_DEVICE_LOGIN}`,
];

/** The tests, over `ports`: those `fails` names must fail, and every other must pass. */
export const signInTests = (
  options: { readonly ports?: AppOptions["ports"]; readonly fails?: ReadonlyArray<string> } = {},
) => {
  const app = (o: AppOptions) => anApp({ ...o, ports: options.ports ?? {} });
  const test = (name: string, self: () => Effect.Effect<void, unknown, never>) => {
    if (options.fails?.includes(name) === true) it.effect.fails(name, self);
    else it.effect(name, self);
  };

  describe("a sign-in is finished only by its own code", () => {
    test("'sign in again' in the second a login was written: the poll asks OpenAI", () => {
      const a = app({ realProviders: {} });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const vault = yield* Vault;
          yield* TestClock.setTime(T0 + 500);
          yield* vault.setWithHint(scope, CHATGPT_LOGIN, LOGIN.json, "old@example.com");
          yield* TestClock.setTime(T0 + 800);
          expect((yield* a.fetch(start())).status).toBe(200);
          yield* TestClock.setTime(T0 + 1800);
          const sent = a.providers?.sent.length ?? 0;
          const polled = yield* a.fetch(poll());
          expect(polled.status).toBe(200);
          expect(a.providers?.sent.length).toBe(sent + 1);
          const view = JSON.parse(polled.text).chatgpt;
          expect(view.sign_in?.user_code).toBe("WXYZ-9876");
          expect(view.login.hint).toBe("old@example.com");
        }),
      );
    });

    test("the login refreshed while the user enters the code: the sign-in goes on", () => {
      const a = app({ realProviders: {} });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const vault = yield* Vault;
          yield* vault.setWithHint(scope, CHATGPT_LOGIN, LOGIN.json, "alice@example.com");
          yield* TestClock.adjust("10 seconds");
          expect((yield* a.fetch(start())).status).toBe(200);
          yield* TestClock.adjust("5 seconds");
          yield* vault.setWithHint(scope, CHATGPT_LOGIN, LOGIN.json, "alice@example.com");
          yield* TestClock.adjust("1 second");
          const sent = a.providers?.sent.length ?? 0;
          const polled = yield* a.fetch(poll());
          expect(polled.status).toBe(200);
          expect(a.providers?.sent.length).toBe(sent + 1);
          expect(JSON.parse(polled.text).chatgpt.sign_in?.user_code).toBe("WXYZ-9876");
        }),
      );
    });

    test("the code entered with a login already there: the new login is stored", () => {
      const a = app({ realProviders: { signIn: "entered" } });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const vault = yield* Vault;
          yield* vault.setWithHint(scope, CHATGPT_LOGIN, LOGIN.json, "old@example.com");
          yield* TestClock.adjust("1 second");
          yield* a.fetch(start());
          const polled = yield* a.fetch(poll());
          expect(polled.status).toBe(200);
          expect(a.providers?.issued).toBe(1);
          expect(JSON.parse(polled.text).chatgpt).toMatchObject({
            login: { hint: "ada@example.com" },
            sign_in: null,
          });
        }),
      );
    });
  });

  describe("a poll changes or removes only the sign-in it read", () => {
    test("pending, while another tab started a sign-in: the new one is kept", () => {
      const a = app({ realProviders: {} });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* signingIn("OLD-1111");
          const { polled, other } = yield* interleave(
            a,
            "/api/accounts/deviceauth/token",
            a.fetch(start()),
          );
          expect(other.status).toBe(200);
          expect(polled.status).toBe(200);
          expect(yield* keptCode).toEqual(Option.some("WXYZ-9876"));
        }),
      );
    });

    test("pending, while another tab cancelled: the sign-in stays cancelled", () => {
      const a = app({ realProviders: {} });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const { polled, other } = yield* interleave(
            a,
            "/api/accounts/deviceauth/token",
            a.fetch(signOut()),
          );
          expect(other.status).toBe(200);
          expect(polled.status).toBe(200);
          expect(yield* keptCode).toEqual(Option.none());
          expect(JSON.parse(polled.text).chatgpt).toEqual({ login: null, sign_in: null });
        }),
      );
    });

    test("the code exchanged while another tab signed out: the workspace stays signed out", () => {
      const a = app({ realProviders: { signIn: "entered" } });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* signingIn(DEVICE.user_code);
          const { polled, other } = yield* interleave(a, "/oauth/token", a.fetch(signOut()));
          expect(other.status).toBe(200);
          expect(polled.status).toBe(409);
          const vault = yield* Vault;
          expect(Option.isNone(yield* vault.status(scope, CHATGPT_LOGIN))).toBe(true);
          expect(yield* keptCode).toEqual(Option.none());
        }),
      );
    });

    test("the code exchanged while another tab started again: neither stored over", () => {
      const a = app({ realProviders: { signIn: "entered" } });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* signingIn("OLD-1111");
          const { polled } = yield* interleave(a, "/oauth/token", a.fetch(start()));
          expect(polled.status).toBe(409);
          const vault = yield* Vault;
          expect(Option.isNone(yield* vault.status(scope, CHATGPT_LOGIN))).toBe(true);
          expect(yield* keptCode).toEqual(Option.some("WXYZ-9876"));
        }),
      );
    });

    test("denied, while another tab started a sign-in: the new one is kept", () => {
      const a = app({ realProviders: { signIn: "denied" } });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* signingIn("OLD-1111");
          const { polled, other } = yield* interleave(
            a,
            "/api/accounts/deviceauth/token",
            a.fetch(start()),
          );
          expect(other.status).toBe(200);
          expect(polled.status).toBe(422);
          expect(yield* keptCode).toEqual(Option.some("WXYZ-9876"));
        }),
      );
    });

    test("a pending poll writes nothing", () => {
      const a = app({ realProviders: { signIn: "slowDown" } });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const from = a.vaultCalls.length;
          expect((yield* a.fetch(poll())).status).toBe(200);
          expect(a.vaultCalls.slice(from)).toEqual([
            // The owner rule opens the caller's GitHub token, to ask GitHub with.
            "open",
            `get ${CHATGPT_DEVICE_LOGIN}`,
            ...VIEW_READS,
          ]);
        }),
      );
    });
  });

  describe("a client gone stops all but the exchange and its write", () => {
    test("gone while OpenAI has yet to answer whether the code was entered: stops at once", () => {
      const a = app({ realProviders: { modes: { "auth.openai.com": "hang" } } });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const from = a.vaultCalls.length;
          const fiber = yield* Effect.forkChild(a.fetch(poll()));
          yield* until(() => a.providers?.sent.length === 1);
          const gone = yield* Effect.forkChild(Fiber.interrupt(fiber));
          yield* until(() => gone.pollUnsafe() !== undefined);
          const atOnce = gone.pollUnsafe() !== undefined;
          // Whatever held on is let go by its timeout, so the world can end.
          yield* TestClock.adjust("15 seconds");
          yield* Fiber.join(gone);
          expect(atOnce).toBe(true);
          // Nothing past the sign-in's read: no view for a client gone.
          expect(a.vaultCalls.slice(from)).toEqual([
            // The owner rule opens the caller's GitHub token, to ask GitHub with.
            "open",
            `get ${CHATGPT_DEVICE_LOGIN}`,
          ]);
        }),
      );
    });
  });

  describe("what a stored sign-in says is shown only as OpenAI's", () => {
    test("a page off OpenAI's sign-in is not linked; OpenAI's is", () => {
      const a = app({});
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const vault = yield* Vault;
          for (const url of [
            "javascript:alert(1)",
            "https://evil.example/phish",
            "https://auth.openai.com.evil.example/",
            "http://auth.openai.com/codex/device",
          ]) {
            yield* vault.setWithHint(
              scope,
              CHATGPT_DEVICE_LOGIN,
              Redacted.make(JSON.stringify({ ...DEVICE, verification_url: url })),
              DEVICE.user_code,
            );
            const view = yield* a.fetch(req("GET", "/api/w/1/settings", { headers: user }));
            expect(JSON.parse(view.text).chatgpt.sign_in.verification_url).toBe(
              "https://auth.openai.com/codex/device",
            );
          }
          yield* vault.setWithHint(
            scope,
            CHATGPT_DEVICE_LOGIN,
            Redacted.make(
              JSON.stringify({ ...DEVICE, verification_url: "https://auth.openai.com/activate" }),
            ),
            DEVICE.user_code,
          );
          const view = yield* a.fetch(req("GET", "/api/w/1/settings", { headers: user }));
          expect(JSON.parse(view.text).chatgpt.sign_in.verification_url).toBe(
            "https://auth.openai.com/activate",
          );
        }),
      );
    });

    test("a started sign-in's hint is its code, never its secret id", () => {
      const a = app({ realProviders: {} });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* a.fetch(start());
          yield* a.fetch(poll());
          const vault = yield* Vault;
          const status = yield* vault.status(scope, CHATGPT_DEVICE_LOGIN);
          expect(Option.map(status, (s) => s.hint)).toEqual(Option.some("WXYZ-9876"));
        }),
      );
    });

    test("a stored sign-in that does not parse: no log line quotes it", () => {
      const a = app({});
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const vault = yield* Vault;
          const canary = "dev_CANARY0in0a0broken0row";
          yield* vault.setWithHint(
            scope,
            CHATGPT_DEVICE_LOGIN,
            Redacted.make(JSON.stringify({ device_auth_id: canary, user_code: 7 })),
            "x",
          );
          const view = yield* a.fetch(req("GET", "/api/w/1/settings", { headers: user }));
          expect(view.status).toBe(500);
          expect(view.text).not.toContain(canary);
          expect(a.logs.join("\n")).not.toContain(canary);
          expect(a.logs.join("\n")).not.toContain("CANARY");
        }),
      );
    });

    test("a login stored is logged, without its tokens", () => {
      const a = app({ realProviders: { signIn: "entered" } });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* signingIn(DEVICE.user_code);
          expect((yield* a.fetch(poll())).status).toBe(200);
          const logs = a.logs.join("\n");
          expect(logs).toContain("a ChatGPT login was added");
          expect(logs).not.toContain("PLANTED0access");
          expect(logs).not.toContain("PLANTED0fake0refresh");
        }),
      );
    });
  });

  describe("a login OpenAI issued is stored, whatever else polls or re-seals meanwhile", () => {
    test("another tab refused the spent code before this tab wrote: this tab's login is stored", () => {
      const tokensIn = Deferred.makeUnsafe<void>();
      const otherDone = Deferred.makeUnsafe<void>();
      let held = false;
      const a = app({
        realProviders: { signIn: "entered" },
        vault: (v) =>
          beforeLoginWrite(v, () =>
            held
              ? Effect.void
              : Effect.andThen(
                  Effect.sync(() => {
                    held = true;
                  }),
                  Effect.andThen(Deferred.succeed(tokensIn, undefined), Deferred.await(otherDone)),
                ),
          ),
      });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* signingIn(DEVICE.user_code);
          const first = yield* Effect.forkChild(a.fetch(poll()));
          yield* Deferred.await(tokensIn);
          const second = yield* a.fetch(poll());
          yield* Deferred.succeed(otherDone, undefined);
          const stored = yield* Fiber.join(first);
          expect([stored.status, second.status]).toEqual([200, 422]);
          expect(a.providers?.issued).toBe(1);
          const vault = yield* Vault;
          expect(Option.map(yield* vault.status(scope, CHATGPT_LOGIN), (l) => l.hint)).toEqual(
            Option.some("ada@example.com"),
          );
          expect(yield* keptCode).toEqual(Option.none());
        }),
      );
    });

    test("another tab polled as the code expired, during this tab's exchange: the login is stored", () => {
      const a = app({ realProviders: { signIn: "entered" } });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const vault = yield* Vault;
          yield* vault.setWithHint(
            scope,
            CHATGPT_DEVICE_LOGIN,
            Redacted.make(JSON.stringify({ ...DEVICE, expires_at: T0_SECS + 1 })),
            DEVICE.user_code,
          );
          const { polled, other } = yield* interleave(
            a,
            "/oauth/token",
            Effect.andThen(TestClock.adjust("1 second"), a.fetch(poll())),
          );
          expect([polled.status, other.status]).toEqual([200, 422]);
          expect(Option.isSome(yield* vault.status(scope, CHATGPT_LOGIN))).toBe(true);
          expect(yield* keptCode).toEqual(Option.none());
        }),
      );
    });

    test("the sign-in re-sealed during the exchange, as a key rotation does: the login is stored", () => {
      const a = app({ realProviders: { signIn: "entered" } });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* signingIn(DEVICE.user_code);
          const vault = yield* Vault;
          const { polled } = yield* interleave(a, "/oauth/token", signingIn(DEVICE.user_code));
          expect(polled.status).toBe(200);
          expect(Option.isSome(yield* vault.status(scope, CHATGPT_LOGIN))).toBe(true);
          expect(yield* keptCode).toEqual(Option.none());
        }),
      );
    });

    test("another sign-in started during the exchange, of another device: not written over", () => {
      const a = app({ realProviders: { signIn: "entered" } });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* signingIn(DEVICE.user_code);
          const vault = yield* Vault;
          const other = Effect.flatMap(Vault, (v) =>
            v.setWithHint(
              scope,
              CHATGPT_DEVICE_LOGIN,
              Redacted.make(
                JSON.stringify({
                  ...DEVICE,
                  device_auth_id: "dev_another",
                  expires_at: T0_SECS + 900,
                }),
              ),
              DEVICE.user_code,
            ),
          );
          const { polled } = yield* interleave(a, "/oauth/token", other);
          expect(polled.status).toBe(409);
          expect(Option.isNone(yield* vault.status(scope, CHATGPT_LOGIN))).toBe(true);
          expect(yield* keptCode).toEqual(Option.some(DEVICE.user_code));
        }),
      );
    });
  });

  describe("signing out leaves the workspace signed out, whenever a poll's write lands", () => {
    for (const [when, at] of [
      ["before the sign-out's first delete", 0],
      ["between its two deletes", 1],
      ["after its second delete", 2],
    ] as const) {
      test(`the poll's login written ${when}: no login, no sign-in`, () => {
        const pollAtWrite = Deferred.makeUnsafe<void>();
        const letPollWrite = Deferred.makeUnsafe<void>();
        const pollWrote = Deferred.makeUnsafe<void>();
        let deletes = 0;
        const release = Effect.andThen(
          Deferred.succeed(letPollWrite, undefined),
          Deferred.await(pollWrote),
        );
        const a = app({
          realProviders: { signIn: "entered" },
          vault: (v) => ({
            ...beforeLoginWrite(
              v,
              () =>
                Effect.andThen(
                  Deferred.succeed(pollAtWrite, undefined),
                  Deferred.await(letPollWrite),
                ),
              () => Deferred.succeed(pollWrote, undefined),
            ),
            delete: (s, name) =>
              Effect.gen(function* () {
                if (deletes === 0 && at === 0) yield* release;
                yield* v.delete(s, name);
                deletes += 1;
                if (deletes === at) yield* release;
              }),
          }),
        });
        return a.run(
          Effect.gen(function* () {
            yield* seed;
            yield* signingIn(DEVICE.user_code);
            const polling = yield* Effect.forkChild(a.fetch(poll()));
            yield* Deferred.await(pollAtWrite);
            const out = yield* a.fetch(signOut());
            const polled = yield* Fiber.join(polling);
            expect(out.status).toBe(200);
            expect(JSON.parse(out.text).chatgpt).toEqual({ login: null, sign_in: null });
            expect([200, 409]).toContain(polled.status);
            const vault = yield* Vault;
            expect(Option.isNone(yield* vault.status(scope, CHATGPT_LOGIN))).toBe(true);
            expect(Option.isNone(yield* vault.status(scope, CHATGPT_DEVICE_LOGIN))).toBe(true);
          }),
        );
      });
    }
  });

  describe("a refusal or an expiry is told, and removes nothing", () => {
    test("OpenAI said no: 422, the sign-in kept but not shown, and the next poll asks nothing", () => {
      const a = app({ realProviders: { signIn: "denied" } });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* signingIn(DEVICE.user_code);
          expect((yield* a.fetch(poll())).status).toBe(422);
          expect(yield* keptCode).toEqual(Option.some(DEVICE.user_code));
          const view = yield* a.fetch(req("GET", "/api/w/1/settings", { headers: user }));
          expect(JSON.parse(view.text).chatgpt.sign_in).toBeNull();
          const sent = a.providers?.sent.length ?? 0;
          const again = yield* a.fetch(poll());
          expect([again.status, again.text]).toEqual([422, "the code expired: sign in again"]);
          expect(a.providers?.sent.length).toBe(sent);
          expect((yield* a.fetch(start())).status).toBe(200);
          expect(yield* keptCode).toEqual(Option.some("WXYZ-9876"));
        }),
      );
    });

    test("the code expired: 422, nothing asked or written, and the view shows no sign-in", () => {
      const a = app({ realProviders: {} });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const vault = yield* Vault;
          yield* vault.setWithHint(
            scope,
            CHATGPT_DEVICE_LOGIN,
            Redacted.make(JSON.stringify({ ...DEVICE, expires_at: T0_SECS + 1 })),
            DEVICE.user_code,
          );
          yield* TestClock.adjust("1 second");
          const view = yield* a.fetch(req("GET", "/api/w/1/settings", { headers: user }));
          expect(JSON.parse(view.text).chatgpt.sign_in).toBeNull();
          const from = a.vaultCalls.length;
          const polled = yield* a.fetch(poll());
          expect([polled.status, polled.text]).toEqual([422, "the code expired: sign in again"]);
          expect(a.providers?.sent.length).toBe(0);
          expect(a.vaultCalls.slice(from)).toEqual([
            // The owner rule opens the caller's GitHub token, to ask GitHub with.
            "open",
            `get ${CHATGPT_DEVICE_LOGIN}`,
          ]);
          expect(yield* keptCode).toEqual(Option.some(DEVICE.user_code));
        }),
      );
    });
  });

  describe("a 429 to a poll slows the client that asked", () => {
    test("the answer's interval is longer than the one given; the stored one is not", () => {
      const a = app({ realProviders: { signIn: "slowDown" } });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* signingIn(DEVICE.user_code);
          const res = yield* a.fetch(poll());
          expect(res.status).toBe(200);
          expect(JSON.parse(res.text).chatgpt.sign_in.interval_secs).toBe(DEVICE.interval_secs + 5);
          const view = yield* a.fetch(req("GET", "/api/w/1/settings", { headers: user }));
          expect(JSON.parse(view.text).chatgpt.sign_in.interval_secs).toBe(DEVICE.interval_secs);
        }),
      );
    });

    test("not yet without a 429: the interval as given", () => {
      const a = app({ realProviders: {} });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* signingIn(DEVICE.user_code);
          const res = yield* a.fetch(poll());
          expect(JSON.parse(res.text).chatgpt.sign_in.interval_secs).toBe(DEVICE.interval_secs);
        }),
      );
    });
  });
};
