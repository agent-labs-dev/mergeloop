// What the Sandbox Worker reads the vault for, over a vault and an isolate's kept Apps of the
// test's own: the App's mint as the vault keeps the App at each call, and each workspace's model
// credential, handed to the proxy as the proxy takes it.
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import { type App, InstallationTokens } from "@mergeloop/github";
import { CredentialsFailed, ModelCredentials } from "@mergeloop/handlers";
import { GITHUB_APP, type Scope, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { forProxy, mintFromVault, workspaceCredential } from "../src/SandboxServices.ts";

const PEM = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;

const appJson = (id: number, pem = PEM) =>
  JSON.stringify({
    id,
    slug: "s",
    client_id: "c",
    client_secret: "fake-client-secret",
    webhook_secret: null,
    pem,
    owner: "o",
    html_url: "https://github.example/apps/s",
  });

/** A vault that holds the App as `stored.text` says now, and records each read. */
const vaultOf = (stored: { text: string | undefined }, reads: Array<string>) =>
  Layer.succeed(
    Vault,
    Vault.of({
      get: (scope: Scope, name: string) =>
        Effect.sync(() => {
          reads.push(`${scope._tag} ${name}`);
          return stored.text === undefined
            ? Option.none()
            : Option.some({
                value: Redacted.make(stored.text),
                version: new Uint8Array([1]),
              } as never);
        }),
    } as never),
  );

const http = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("no request is sent here")),
);

/** Kept Apps that record each App key asked for, each App's mint by the App's id and its scope. */
const keptOf = (keys: Array<string>, mints: Array<string>, build: boolean) =>
  Layer.succeed(
    InstallationTokens,
    InstallationTokens.of({
      app: (key: string, make: Effect.Effect<App["Service"]>) =>
        Effect.gen(function* () {
          keys.push(key);
          const app = build ? yield* make : undefined;
          return {
            ...(app as App["Service"]),
            mint: (id: number, scope?: unknown) =>
              Effect.sync(() => {
                mints.push(
                  `${app?.appId ?? "?"} ${id}${scope === undefined ? "" : ` ${JSON.stringify(scope)}`}`,
                );
                return { token: Redacted.make("fake-token"), expiresAtMs: 1 } as never;
              }),
          };
        }),
      of: () => Effect.die("not asked here"),
    } as never),
  );

const mintWith = (stored: { text: string | undefined }, build = false) => {
  const reads: Array<string> = [];
  const keys: Array<string> = [];
  const mints: Array<string> = [];
  const layer = Layer.mergeAll(vaultOf(stored, reads), http, keptOf(keys, mints, build));
  return { reads, keys, mints, mint: Effect.provide(mintFromVault, layer) };
};

describe("the App's mint, as the vault keeps the App", () => {
  it.effect("fails as GitHub failing does before there is an App, the vault read at the call", () =>
    Effect.gen(function* () {
      const t = mintWith({ text: undefined });
      const app = yield* t.mint;
      expect(t.reads).toEqual([]);
      const e = yield* Effect.flip(app.mint(7));
      expect(e._tag).toBe("GitHubFailed");
      expect(t.reads).toEqual([`Instance ${GITHUB_APP}`]);
      expect(t.keys).toEqual([]);
    }),
  );

  it.effect("fails without quoting the record, for an App that does not parse", () =>
    Effect.gen(function* () {
      const t = mintWith({ text: '{"id":1,"pem":"fake-pem-value"' });
      const e = yield* Effect.flip((yield* t.mint).mint(7));
      expect(e._tag).toBe("GitHubFailed");
      expect(JSON.stringify(e)).not.toContain("fake-pem-value");
    }),
  );

  it.effect(
    "mints through the App of the stored id, built from its key, with the scope asked",
    () =>
      Effect.gen(function* () {
        const t = mintWith({ text: appJson(41) }, true);
        const app = yield* t.mint;
        yield* app.mint(7);
        const scope = { repository_ids: [9], permissions: { contents: "read" } } as const;
        yield* app.mint(7, scope);
        expect(t.mints).toEqual(["41 7", `41 7 ${JSON.stringify(scope)}`]);
      }),
  );

  it.effect("reads the App anew at each call: one replaced is the one minted through", () =>
    Effect.gen(function* () {
      const stored = { text: appJson(41) as string | undefined };
      const t = mintWith(stored);
      const app = yield* t.mint;
      yield* app.mint(7);
      yield* app.mint(8);
      stored.text = appJson(42);
      yield* app.mint(9);
      expect(t.reads).toHaveLength(3);
      // The same App is the same key, kept; another App is another key.
      expect(t.keys[0]).toBe(t.keys[1]);
      expect(t.keys[2]).not.toBe(t.keys[0]);
      expect(t.keys.join()).not.toContain("BEGIN");
    }),
  );
});

describe("the proxy's credential, as the workspace keeps it", () => {
  it("is none for none, a key as it is, and a login without the store's expiry", () => {
    expect(forProxy(Option.none())).toBeNull();
    const key = Redacted.make("fake-api-key");
    expect(forProxy(Option.some({ kind: "apiKey", key }))).toEqual({ kind: "apiKey", key });
    const accessToken = Redacted.make("fake-access-token");
    expect(
      forProxy(Option.some({ kind: "chatgpt", accessToken, accountId: "a", expiresAt: 5 })),
    ).toEqual({ kind: "chatgpt", accessToken, accountId: "a" });
  });

  it.effect("is asked of the workspace of the job's installation, for the provider", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const credentials = Layer.succeed(
        ModelCredentials,
        ModelCredentials.of({
          renewedLogin: () => Effect.die("not asked here"),
          credential: (scope, provider) =>
            Effect.sync(() => {
              asked.push(`${JSON.stringify(scope)} ${provider}`);
              return Option.some({ kind: "apiKey", key: Redacted.make("fake-api-key") });
            }),
        }),
      );
      const got = yield* Effect.provide(workspaceCredential(12, "anthropic"), credentials);
      expect(got?.kind).toBe("apiKey");
      expect(asked).toEqual(['{"_tag":"Installation","installationId":12} anthropic']);
    }),
  );

  it.effect("that cannot be given is logged by its tag alone, and fails as it did", () =>
    Effect.gen(function* () {
      const credentials = Layer.succeed(
        ModelCredentials,
        ModelCredentials.of({
          credential: () =>
            Effect.fail(new CredentialsFailed({ message: "a vault's own words, fake-secret" })),
        }),
      );
      const logs: Array<string> = [];
      const exit = yield* Effect.exit(
        Effect.provide(workspaceCredential(12, "openai"), credentials).pipe(
          Effect.provide(
            Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
          ),
        ),
      );
      expect(exit._tag).toBe("Failure");
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("failure=CredentialsFailed");
      expect(logs[0]).toContain("installationId=12");
      expect(logs[0]).not.toContain("fake-secret");
      expect(logs[0]).not.toContain("own words");
    }),
  );
});
