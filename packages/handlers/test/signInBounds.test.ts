// What OpenAI's sign-in sends that is kept or shown, bounded where it is read: the user code a
// start stores as its hint and shows, and the email or account a login stores as its hint. A code
// that does not fit is OpenAI failing, 502, before anything is kept; a hint that does not fit is
// replaced, so a login OpenAI issued is never lost for the sake of its label.
import { describe, it } from "@effect/vitest";
import { CHATGPT_DEVICE_LOGIN, CHATGPT_LOGIN, Scope, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { expect } from "vitest";
import { ModelProviders, make } from "../src/Providers.ts";
import { jwt } from "./fixtures/providers/cases.ts";
import { headersOf } from "./routes.ts";
import { app, DEVICE, req, T0_SECS } from "./support.ts";
import { seed } from "./walk.ts";

const user = headersOf("user");
const scope = Scope.installation(1);
const AUTH = "https://api.openai.com/auth";
const start = () => req("POST", "/api/w/1/settings/chatgpt", { headers: user });
const poll = () => req("POST", "/api/w/1/settings/chatgpt/poll", { headers: user });

/** OpenAI's sign-in, answering a start with `body` as written. */
const startingWith = (body: string) =>
  Layer.succeed(
    ModelProviders,
    make(
      HttpClient.make((r) =>
        Effect.succeed(HttpClientResponse.fromWeb(r, new Response(body, { status: 200 }))),
      ),
    ),
  );

/** OpenAI's sign-in, the code entered, its tokens' id token claiming `email`. */
const signedInAs = (email: unknown, account = "acct_1") =>
  Layer.succeed(
    ModelProviders,
    make(
      HttpClient.make((r) => {
        const body =
          new URL(r.url).pathname === "/api/accounts/deviceauth/token"
            ? { authorization_code: "ac1", code_verifier: "cv1" }
            : {
                access_token: jwt({ exp: 1_900_000_000, [AUTH]: { chatgpt_account_id: account } }),
                refresh_token: "rt1",
                id_token: jwt({ email, [AUTH]: { chatgpt_account_id: account } }),
              };
        return Effect.succeed(
          HttpClientResponse.fromWeb(r, new Response(JSON.stringify(body), { status: 200 })),
        );
      }),
    ),
  );

const signingIn = Effect.flatMap(Vault, (vault) =>
  vault.setWithHint(
    scope,
    CHATGPT_DEVICE_LOGIN,
    Redacted.make(JSON.stringify({ ...DEVICE, expires_at: T0_SECS + 900 })),
    DEVICE.user_code,
  ),
);

describe("a user code OpenAI sends is kept and shown only if it is one", () => {
  it.effect.each([
    ["longer than any code", JSON.stringify("C".repeat(65))],
    ["past the hint's cap", JSON.stringify("C".repeat(1025))],
    ["empty", '""'],
    ["with a line break and a direction override", JSON.stringify("AB\r\n‮CD")],
    ["with a NUL", JSON.stringify("AB\u0000CD")],
    ["with a lone surrogate", '"A\\uD800B"'],
    ["with a space", JSON.stringify("AB CD")],
    ["not ASCII", JSON.stringify("ÄBCD-1234")],
  ])("%s: 502, nothing kept", ([, code]) => {
    const a = app({
      modelProviders: startingWith(`{"device_auth_id":"dev1","user_code":${code},"interval":"5"}`),
    });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const vault = yield* Vault;
        const before = yield* vault.status(scope, CHATGPT_DEVICE_LOGIN);
        const res = yield* a.fetch(start());
        expect([res.status, res.text]).toEqual([
          502,
          "OpenAI's sign-in: its answer does not parse",
        ]);
        expect(yield* vault.status(scope, CHATGPT_DEVICE_LOGIN)).toEqual(before);
      }),
    );
  });

  it.effect.each([["ABCD-1234"], ["C".repeat(64)], ["!~"]])("%s: kept and shown", ([code]) => {
    const a = app({
      modelProviders: startingWith(JSON.stringify({ device_auth_id: "d", user_code: code })),
    });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const res = yield* a.fetch(start());
        expect(res.status).toBe(200);
        expect(JSON.parse(res.text).chatgpt.sign_in.user_code).toBe(code);
      }),
    );
  });
});

describe("a login's hint is what OpenAI claims only if it fits; the login is stored either way", () => {
  it.effect.each([
    ["an email", "ada@example.com", "ada@example.com"],
    ["an email past the hint's cap", `${"a".repeat(1020)}@example.com`, "acct_1"],
    ["an email of 255 characters", `${"a".repeat(243)}@example.com`, "acct_1"],
    [
      "an email of 254 characters",
      `${"a".repeat(242)}@example.com`,
      `${"a".repeat(242)}@example.com`,
    ],
    ["an email with a lone surrogate", "a\uD800@example.com", "acct_1"],
    ["an email with a NUL", "a\u0000@example.com", "acct_1"],
    ["an email with a direction override", "‮moc.elpmaxe@ada", "acct_1"],
    ["an empty email", "", "acct_1"],
    ["no email", null, "acct_1"],
  ])("%s: the login stored, its hint fit to show", ([, email, hint]) => {
    const a = app({ modelProviders: signedInAs(email) });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* signingIn;
        const res = yield* a.fetch(poll());
        expect(res.status).toBe(200);
        const vault = yield* Vault;
        expect(Option.map(yield* vault.status(scope, CHATGPT_LOGIN), (s) => s.hint)).toEqual(
          Option.some(hint),
        );
      }),
    );
  });

  it.effect("neither the email nor the account fits: a fixed hint, the login stored", () => {
    const a = app({ modelProviders: signedInAs("a\u0000b", `acct\u0000${"x".repeat(2000)}`) });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* signingIn;
        expect((yield* a.fetch(poll())).status).toBe(200);
        const vault = yield* Vault;
        expect(Option.map(yield* vault.status(scope, CHATGPT_LOGIN), (s) => s.hint)).toEqual(
          Option.some("a ChatGPT account"),
        );
      }),
    );
  });
});
