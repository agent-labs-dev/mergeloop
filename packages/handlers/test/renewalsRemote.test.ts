// A workspace's renewals asked of their one writer elsewhere (`Renewals.remote`), as an isolate's
// model credentials do: each answer the writer gives (`RenewalAnswer`) read back as what it was,
// what a job is then told, and one ask in flight at a time, the next asked anew once it answered.
import { describe, expect, it } from "@effect/vitest";
import { CHATGPT_LOGIN, Scope, SecretRows, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import {
  answerOf,
  fromAnswer,
  ModelCredentials,
  type RenewalAnswer,
  Renewals,
} from "../src/ModelCredentials.ts";
import { ModelProviders, ProviderFailed, RefreshRefused } from "../src/Providers.ts";
import { FakeProviders } from "./fakeProviders.ts";
import { jwt } from "./fixtures/providers/cases.ts";

const W = Scope.installation(7);
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
const GRANT = { access_token: "at_fake", account_id: "acct", expires_at: 9_999_999_999 };

/** An isolate's credentials, its renewals asked of `ask`; its login expired. */
const isolate = (ask: (scope: Scope) => Effect.Effect<RenewalAnswer, unknown>) =>
  Effect.gen(function* () {
    const vault = yield* Vault;
    yield* vault.setWithHint(
      W,
      CHATGPT_LOGIN,
      JSON.stringify({
        access_token: jwt({
          exp: 1,
          "https://api.openai.com/auth": { chatgpt_account_id: "acct" },
        }),
        refresh_token: "rt_fake",
        account_id: "acct",
        email: null,
        expires_at: 1,
      }),
      "acct",
    );
    const context = yield* Layer.build(
      ModelCredentials.layer.pipe(
        Layer.provide(Renewals.remote(ask)),
        Layer.provide(
          ModelProviders.layer.pipe(
            Layer.provide(Layer.succeed(HttpClient.HttpClient, new FakeProviders().client)),
          ),
        ),
        Layer.provide(Layer.succeed(Vault, vault)),
      ),
    );
    return Effect.exit(
      Effect.gen(function* () {
        return yield* (yield* ModelCredentials).credential(W, "openai");
      }).pipe(Effect.provide(context)),
    );
  }).pipe(
    Effect.provide(Vault.layerFromKeys(Redacted.make(KEY))),
    Effect.provide(SecretRows.memory()),
  );

const said = (exit: Exit.Exit<unknown, unknown>) => JSON.stringify(exit);

describe("a writer's answer, as an isolate reads it", () => {
  it.effect("is the grant it answered, and none for none", () =>
    Effect.gen(function* () {
      expect(yield* fromAnswer({ _tag: "None" })).toEqual(Option.none());
      expect(yield* fromAnswer({ _tag: "Login", ...GRANT })).toEqual(Option.some(GRANT));
      const ask = yield* isolate(() => Effect.succeed({ _tag: "None" }));
      // None: the workspace has no login, so the key is looked for, and there is none.
      expect(yield* ask).toEqual(Exit.succeed(Option.none()));
    }),
  );

  it.effect("tells a job to sign in again only for a refusal; any other failure, not reached", () =>
    Effect.gen(function* () {
      const failed = (transient: boolean): RenewalAnswer => ({
        _tag: "Failed",
        kind: "provider",
        message: "x",
        transient,
      });
      const now = yield* isolate(() => Effect.succeed(failed(true)));
      expect(said(yield* now)).toContain("could not be reached");
      // Not transient, and not on the refusal list: still the provider not reached.
      const lasting = yield* isolate(() => Effect.succeed(failed(false)));
      expect(said(yield* lasting)).toContain("could not be reached");
      expect(said(yield* lasting)).not.toContain("sign in again");
      const refused = yield* isolate(() => Effect.succeed({ _tag: "Refused", message: "x" }));
      expect(said(yield* refused)).toContain("sign in again");
    }),
  );

  it.effect("is asked anew once an ask has answered, whatever it answered", () =>
    Effect.gen(function* () {
      const answers: Array<RenewalAnswer> = [
        { _tag: "Failed", kind: "provider", message: "x", transient: true },
        { _tag: "Login", ...GRANT },
      ];
      let asked = 0;
      const ask = yield* isolate(() =>
        Effect.sync(() => {
          asked++;
          return answers.shift() ?? { _tag: "None" };
        }),
      );
      expect((yield* ask)._tag).toBe("Failure");
      expect((yield* ask)._tag).toBe("Success");
      expect(asked).toBe(2);
    }),
  );

  it("is written from a renewal's outcome: the grant alone, and each failure as it was", () => {
    const login = { ...GRANT, refresh_token: "rt_secret", email: "me@example.com" };
    const ok = answerOf(Exit.succeed(Option.some(login)));
    expect(ok).toEqual({ _tag: "Login", ...GRANT });
    expect(answerOf(Exit.succeed(Option.none()))).toEqual({ _tag: "None" });
    expect(answerOf(Exit.fail(new RefreshRefused({ message: "no" })))).toEqual({
      _tag: "Refused",
      message: "no",
    });
    for (const transient of [true, false])
      expect(answerOf(Exit.fail(new ProviderFailed({ message: "x", transient })))).toEqual({
        _tag: "Failed",
        kind: "provider",
        message: "x",
        transient,
      });
    // A login that did not read where the writer is: said as one that does not read here.
    expect(answerOf(Exit.fail({ _tag: "SecretRowsError" }))).toEqual({
      _tag: "Failed",
      kind: "credentials",
      message: "the workspace's ChatGPT login could not be read",
    });
  });

  it.effect("tells a job the login could not be read where the writer's vault did not read", () =>
    Effect.gen(function* () {
      const unread = yield* isolate(() =>
        Effect.succeed(answerOf(Exit.fail({ _tag: "SecretRowsError" }))),
      );
      const exit = yield* unread;
      expect(said(exit)).toContain("the workspace's ChatGPT login could not be read");
      expect(said(exit)).not.toContain("could not be reached");
    }).pipe(
      Effect.provide(Vault.layerFromKeys(Redacted.make(KEY))),
      Effect.provide(SecretRows.memory()),
    ),
  );

  it.effect("tells a job the provider was not reached where the writer could not be asked", () =>
    Effect.gen(function* () {
      const gone = yield* isolate(() => Effect.fail(new Error("the binding failed")));
      const exit = yield* gone;
      expect(said(exit)).toContain("could not be reached");
      expect(said(exit)).not.toContain("the binding failed");
    }).pipe(
      Effect.provide(Vault.layerFromKeys(Redacted.make(KEY))),
      Effect.provide(SecretRows.memory()),
    ),
  );
});
