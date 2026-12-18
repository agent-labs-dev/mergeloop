// Not in the Rust suite, which signs with a fake HS256 key: the App's JWT and its installation
// tokens. Keys are generated per run; none is committed.
import { generateKeyPairSync, type KeyObject, verify } from "node:crypto";
import { inspect } from "node:util";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { pemToPkcs8 } from "../src/auth/jwt.ts";
import { App, scopedToken, Tokens } from "../src/auth/Tokens.ts";
import { answeredBy, type Call, scripted } from "./support/fake.ts";

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs1 = keys.privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const pkcs8 = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

/** The JWT's header and claims, once its signature checks out with `publicKey`. */
const verified = (jwt: string, publicKey: KeyObject) => {
  const [header = "", claims = "", signature = ""] = jwt.split(".");
  const ok = verify(
    "sha256",
    Buffer.from(`${header}.${claims}`),
    publicKey,
    Buffer.from(signature, "base64url"),
  );
  expect(ok).toBe(true);
  return { header: decode(header), claims: decode(claims) };
};

/** A GitHub that mints `t1`, `t2`, ... for installation 9, and the calls it got. */
const minting = () => {
  let minted = 0;
  return answeredBy((call: Call) => {
    if (call.method === "POST" && call.path === "/app/installations/9/access_tokens") {
      minted++;
      return [201, "", JSON.stringify({ token: `t${minted}`, expires_at: "2026-12-08T13:00:00Z" })];
    }
    return [404, "", '{"message":"Not Found"}'];
  });
};

const appLayer = (pem: string) => App.layer({ appId: 42, privateKey: Redacted.make(pem) });

describe("auth", () => {
  for (const [form, pem] of [
    ["pkcs1", pkcs1],
    ["pkcs8", pkcs8],
  ] as const) {
    it.effect(`theJwtIsSignedWithAKeyIn${form === "pkcs1" ? "Pkcs1" : "Pkcs8"}`, () =>
      Effect.gen(function* () {
        expect(pem).toContain(form === "pkcs1" ? "BEGIN RSA PRIVATE KEY" : "BEGIN PRIVATE KEY");
        yield* TestClock.setTime(1_800_000_000_000);
        const { http } = minting();
        const jwt = yield* App.use((app) => app.jwt).pipe(
          Effect.provide(appLayer(pem).pipe(Layer.provide(http))),
        );
        const { header, claims } = verified(Redacted.value(jwt), keys.publicKey);
        expect(header).toEqual({ typ: "JWT", alg: "RS256" });
        expect(claims).toEqual({ iat: 1_800_000_000 - 60, exp: 1_800_000_000 + 540, iss: "42" });
      }),
    );
  }

  it("aPkcs1KeyIsWrappedAsNodeWrapsIt", () => {
    const der = keys.privateKey.export({ type: "pkcs8", format: "der" });
    expect(Buffer.from(pemToPkcs8(pkcs1)).equals(der)).toBe(true);
    expect(Buffer.from(pemToPkcs8(pkcs8)).equals(der)).toBe(true);
  });

  it.effect("aKeyThatIsNoKeyFailsWithoutQuotingIt", () =>
    Effect.gen(function* () {
      const { http } = minting();
      const bad = "-----BEGIN RSA PRIVATE KEY-----\nc2VjcmV0\n-----END RSA PRIVATE KEY-----";
      const e = yield* Effect.flip(
        Layer.build(appLayer(bad).pipe(Layer.provide(http))).pipe(Effect.scoped),
      );
      expect(e._tag).toBe("GitHubFailed");
      expect(e.reason).not.toContain("c2VjcmV0");
    }),
  );

  it.effect("theInstallationTokenIsMintedOnceAndAgain5MinutesBeforeItExpires", () =>
    Effect.gen(function* () {
      const { http, calls } = minting();
      const layer = Tokens.layerMemory(9).pipe(Layer.provide(appLayer(pkcs1)), Layer.provide(http));
      yield* Effect.gen(function* () {
        const tokens = yield* Tokens;
        expect(tokens.installationId).toBe(9);
        const first = yield* tokens.token;
        expect(Redacted.value(first)).toBe("t1");
        expect(Redacted.value(yield* tokens.token)).toBe("t1");
        // Concurrent callers wait for one mint.
        yield* Effect.all([tokens.token, tokens.token], { concurrency: "unbounded" });
        expect(calls.length).toBe(1);
        // A JWT goes with the mint, and no body.
        expect(calls[0]?.body).toBe("");
        verified(calls[0]?.token ?? "", keys.publicKey);
        yield* TestClock.adjust("54 minutes");
        yield* TestClock.adjust("59 seconds");
        expect(Redacted.value(yield* tokens.token)).toBe("t1");
        yield* TestClock.adjust("1 second");
        expect(Redacted.value(yield* tokens.token)).toBe("t2");
        expect(calls.length).toBe(2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("aScopedTokenAsksForOneRepoByItsIdAndItsPermissions", () =>
    Effect.gen(function* () {
      const { http, calls } = minting();
      const minted = yield* scopedToken(9, 501, { contents: "read" }).pipe(
        Effect.provide(appLayer(pkcs8).pipe(Layer.provide(http))),
      );
      expect(Redacted.value(minted.token)).toBe("t1");
      expect(minted.expiresAt).toBe("2026-12-08T13:00:00Z");
      expect(minted.expiresAtMs).toBe(Date.parse("2026-12-08T13:00:00Z"));
      expect(JSON.parse(calls[0]?.body ?? "")).toEqual({
        repository_ids: [501],
        permissions: { contents: "read" },
      });
    }),
  );

  it.effect("aMintSaysWhatGitHubGranted", () =>
    Effect.gen(function* () {
      const answer = (granted: object) =>
        answeredBy(() => [
          201,
          "",
          JSON.stringify({ token: "t1", expires_at: "2026-12-08T13:00:00Z", ...granted }),
        ]);
      const mint = (granted: object) =>
        scopedToken(9, 501, { contents: "write" }).pipe(
          Effect.provide(appLayer(pkcs8).pipe(Layer.provide(answer(granted).http))),
          Effect.map((m) => m.granted),
        );
      expect(
        yield* mint({
          repository_selection: "selected",
          repositories: [{ id: 501, full_name: "o/r" }],
          permissions: { contents: "write", metadata: "read" },
        }),
      ).toEqual({
        repositorySelection: "selected",
        repositoryIds: [501],
        permissions: { contents: "write", metadata: "read" },
      });
      // None of the shape GitHub documents is none.
      expect(
        yield* mint({
          repository_selection: 1,
          repositories: [{ id: 501 }, { id: "502" }],
          permissions: { contents: "write", metadata: 1 },
        }),
      ).toEqual({
        repositorySelection: undefined,
        repositoryIds: undefined,
        permissions: undefined,
      });
      expect(yield* mint({})).toEqual({
        repositorySelection: undefined,
        repositoryIds: undefined,
        permissions: undefined,
      });
    }),
  );

  it.effect("aScopedMintIsOneRequestWhateverItIsAnswered", () =>
    Effect.gen(function* () {
      for (const [status, headers, body, tag] of [
        [502, "", "{}", "GitHubFailed"],
        [500, "", "{}", "GitHubFailed"],
        [429, "retry-after: 60\r\n", '{"message":"slow down"}', "GitHubRateLimited"],
        [404, "", '{"message":"Not Found"}', "GitHubNotFound"],
        // A redirect is followed nowhere, whichever: neither sent again nor read as a refusal.
        ...[301, 302, 303, 307, 308].map(
          (s) => [s, "location: https://api.github.com/elsewhere\r\n", "", "GitHubFailed"] as const,
        ),
      ] as const) {
        const { http, calls } = answeredBy((call) =>
          call.path === "/app/installations/9/access_tokens"
            ? [status, headers, body]
            : [404, "", '{"message":"Not Found"}'],
        );
        const e = yield* Effect.flip(
          scopedToken(9, 501, { contents: "read" }).pipe(
            Effect.provide(appLayer(pkcs8).pipe(Layer.provide(http))),
          ),
        );
        expect(e._tag, `${status}`).toBe(tag);
        expect(calls.length, `${status}`).toBe(1);
      }
    }),
  );

  it.effect("anInstallationsMintIsSentAgainAfterA5xx", () =>
    Effect.gen(function* () {
      const { http, calls } = scripted([
        [502, "", "{}"],
        [201, "", JSON.stringify({ token: "t1", expires_at: "2026-12-08T13:00:00Z" })],
      ]);
      const fiber = yield* Effect.forkChild(
        Effect.exit(
          App.use((app) => app.mint(9)).pipe(
            Effect.provide(appLayer(pkcs8).pipe(Layer.provide(http))),
          ),
        ),
      );
      for (let i = 0; i < 40; i++) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
        yield* TestClock.adjust("1 second");
      }
      expect((yield* Fiber.join(fiber))._tag).toBe("Success");
      expect(calls.length).toBe(2);
    }),
  );

  it.effect("aMissingInstallationIsNotFound", () =>
    Effect.gen(function* () {
      const { http } = minting();
      const e = yield* Effect.flip(
        App.use((app) => app.mint(10)).pipe(
          Effect.provide(appLayer(pkcs8).pipe(Layer.provide(http))),
        ),
      );
      expect(e).toMatchObject({ _tag: "GitHubNotFound", what: "installation 10" });
    }),
  );

  it("aTokenPrintsRedacted", () => {
    const layer = Tokens.layerFixed(1, "ghs_secret");
    const token = Effect.runSync(Tokens.use((t) => t.token).pipe(Effect.provide(layer)));
    for (const shown of [String(token), JSON.stringify(token), inspect(token), `${token}`]) {
      expect(shown).not.toContain("ghs_secret");
    }
    expect(Redacted.value(token)).toBe("ghs_secret");
  });
});
