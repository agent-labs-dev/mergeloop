// The first-run setup across a Worker's isolates, written as the sequences a review reproduced:
// the owner unlocks on one isolate and goes on on another; two callbacks race to store the App;
// setup ends for good once the App exists. Not in the Rust, which runs as one process.
import { describe, expect, it } from "@effect/vitest";
import { User } from "@mergeloop/github";
import { GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { Auth } from "../src/Auth.ts";
import { SetupToken } from "../src/config.ts";
import { Seen } from "../src/Seen.ts";
import {
  app,
  appJson,
  bodyOf,
  type Call,
  params,
  redirectOf,
  type Scripted,
  setupSession,
  statusOf,
  stored,
  withCookies,
  world,
} from "./support.ts";

/** A full-entropy setup token, as a deploy generates it. */
const TOKEN = "st_9fK2mQ7xR4vL8pW1zN6cJ3hT5yB0dG7a";

/** Another isolate of the same Worker: the same stores and environment, nothing in memory. */
const isolate = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.provide(
    self,
    Layer.fresh(Auth.layer).pipe(
      Layer.provide(Layer.fresh(Seen.layerMemory)),
      Layer.provide(Layer.fresh(SetupToken.layerConfig)),
    ),
  );

const conversion = (slug: string) => ({
  id: 9,
  slug,
  client_id: "Iv1",
  client_secret: "cs",
  webhook_secret: null,
  pem: "p",
  owner: { login: "acme" },
  html_url: `https://github.com/apps/${slug}`,
});

/** GitHub converts each manifest code into an App of its own. */
const github = (call: Call): Scripted => {
  const m = /^\/app-manifests\/([^/]+)\/conversions$/.exec(call.path);
  return m === null ? [404, "", "{}"] : [201, "", JSON.stringify(conversion(`mergeloop-${m[1]}`))];
};

const setupCookie = (reply: Parameters<typeof redirectOf>[0] | { _tag: string }) => {
  if (reply._tag !== "NoContent" || !("cookies" in reply)) throw new Error(reply._tag);
  return (reply.cookies as ReadonlyArray<string>)[0]?.split(";")[0] ?? "";
};

const startState = (auth: Auth["Service"], cookie: string) =>
  Effect.map(
    auth.startManifest(withCookies(cookie), { owner: "acme", organization: false }),
    (r) => {
      if (r._tag !== "Json") throw new Error(`${r._tag} ${JSON.stringify(r)}`);
      return r.cookies[0]?.split(";")[0]?.slice("mp_manifest=".length) ?? "";
    },
  );

describe("setup across isolates", () => {
  it.effect("theOwnerUnlocksOnOneIsolateAndGoesOnOnAnother", () =>
    world({ hostedApp: false, setupToken: TOKEN }).run(
      Effect.gen(function* () {
        const cookie = setupCookie(
          yield* isolate(Effect.flatMap(Auth, (a) => a.unlock({ token: TOKEN }))),
        );
        // The next request lands elsewhere: it knows the token too, and the session is shared.
        const state = yield* isolate(Effect.flatMap(Auth, (a) => startState(a, cookie)));
        expect(state).toMatch(/^[A-Za-z0-9_-]{32}$/);
        expect(
          statusOf(yield* isolate(Effect.flatMap(Auth, (a) => a.unlock({ token: TOKEN })))),
        ).toBe(204);
      }),
    ),
  );

  it.effect("onceTheAppExistsSetupIsDoneWhateverTheToken", () =>
    Effect.gen(function* () {
      // Done says done: with the token unset, weak or strong, once the App is there.
      for (const setupToken of [undefined, "admin", TOKEN]) {
        const reply = yield* world({
          hostedApp: false,
          ...(setupToken === undefined ? {} : { setupToken }),
        }).run(
          Effect.gen(function* () {
            const vault = yield* Vault;
            yield* vault.set(Scope.instance, GITHUB_APP, appJson(app));
            return yield* Effect.flatMap(Auth, (a) => a.unlock({ token: TOKEN }));
          }),
        );
        expect(reply).toMatchObject({ status: 409, body: "Setup is done. Sign in with GitHub." });
      }
    }),
  );

  it.effect("aWeakTokenIsSetupOffAndNoGuessUnlocksIt", () =>
    Effect.gen(function* () {
      for (const setupToken of [
        "admin",
        "\ufeff",
        "x".repeat(31),
        `${"x".repeat(31)}\u00e9`,
        `${"x".repeat(16)} ${"x".repeat(16)}`,
        `${"x".repeat(32)}\u0007`,
        `${"x".repeat(32)}\u007f`,
      ]) {
        const w = world({ hostedApp: false, setupToken });
        const replies = yield* w.run(
          Effect.gen(function* () {
            const auth = yield* Auth;
            const out = [];
            for (let i = 0; i < 100; i++) out.push(yield* auth.unlock({ token: `guess${i}` }));
            out.push(yield* auth.unlock({ token: setupToken }));
            return out;
          }),
        );
        for (const r of replies) {
          expect(statusOf(r), JSON.stringify(setupToken)).toBe(409);
          expect(bodyOf(r)).toContain("openssl rand -base64 32");
          expect(bodyOf(r)).not.toContain("of your own");
        }
      }
      // At 32 printable characters, it unlocks.
      const strong = "!".repeat(16) + "~".repeat(16);
      const ok = yield* world({ hostedApp: false, setupToken: strong }).run(
        Effect.flatMap(Auth, (a) => a.unlock({ token: strong })),
      );
      expect(statusOf(ok)).toBe(204);
    }),
  );

  it.effect("withoutTheTokenSetSetupIsOffAndSaysHowToTurnItOn", () =>
    Effect.gen(function* () {
      for (const setupToken of [undefined, "", "   "]) {
        const reply = yield* world({
          hostedApp: false,
          ...(setupToken === undefined ? {} : { setupToken }),
        }).run(Effect.flatMap(Auth, (a) => a.unlock({ token: "" })));
        expect(statusOf(reply)).toBe(409);
        expect(bodyOf(reply)).toContain("MERGELOOP_SETUP_TOKEN");
      }
    }),
  );

  it.effect("setupEndsForGoodOnEveryIsolateOnceTheAppExists", () =>
    world({ hostedApp: false, setupToken: TOKEN, github }).run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const cookie = setupCookie(yield* auth.unlock({ token: TOKEN }));
        const state = yield* startState(auth, cookie);
        const done = yield* isolate(
          Effect.flatMap(Auth, (a) =>
            a.manifestCallback(
              withCookies(cookie, `mp_manifest=${state}`),
              params(`code=one&state=${state}`),
            ),
          ),
        );
        const { location, cookies } = redirectOf(done);
        expect(location).toBe("https://github.com/apps/mergeloop-one/installations/new");
        // The setup session ends with setup: deleted, and its cookie cleared.
        expect(cookies).toEqual(["mp_manifest=", "mp_session="]);
        expect(yield* stored(cookie.slice("mp_session=".length))).toEqual(Option.none());
        // On this isolate and any other, the token unlocks nothing now.
        for (const run of [<A, E, R>(e: Effect.Effect<A, E, R>) => e, isolate]) {
          const again = yield* run(Effect.flatMap(Auth, (a) => a.unlock({ token: TOKEN })));
          expect(again).toMatchObject({ status: 409, body: "Setup is done. Sign in with GitHub." });
        }
      }),
    ),
  );

  it.effect("twoCallbacksRacingStoreOneAppAndTheLoserIsToldItsAppIsUnused", () => {
    // The second callback checked for an App before the first stored its own: the vault it reads
    // says none, as another isolate's would, until its own write.
    let blind = true;
    return world({
      hostedApp: false,
      setupToken: TOKEN,
      github,
      vault: (v) => ({
        ...v,
        get: (scope, name) =>
          blind && name === GITHUB_APP ? Effect.succeed(Option.none()) : v.get(scope, name),
      }),
    }).run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const cookie = setupCookie(yield* auth.unlock({ token: TOKEN }));
        const state = yield* startState(auth, cookie);
        const callback = (code: string) =>
          auth.manifestCallback(
            withCookies(cookie, `mp_manifest=${state}`),
            params(`code=${code}&state=${state}`),
          );
        const first = redirectOf(yield* callback("first"));
        expect(first.location).toBe("https://github.com/apps/mergeloop-first/installations/new");
        yield* setupSession("setup2");
        const second = yield* auth.manifestCallback(
          withCookies("mp_session=setup2", `mp_manifest=${state}`),
          params(`code=second&state=${state}`),
        );
        const loser = decodeURIComponent(redirectOf(second).location);
        expect(loser.startsWith("/?error=")).toBe(true);
        expect(loser).toContain("already exists");
        expect(loser).toContain("mergeloop-second");
        expect(loser).toContain("unused");
        expect(loser).toContain("delete");
        // The first App stands.
        blind = false;
        const vault = yield* Vault;
        const kept = Option.getOrThrow(yield* vault.get(Scope.instance, GITHUB_APP));
        expect(JSON.parse(Redacted.value(kept.value)).slug).toBe("mergeloop-first");
        void User;
      }),
    );
  });

  it.effect("aFiveHundredOfAFlowLeavesItsReasonInTheLog", () => {
    const w = world({ hostedApp: false, setupToken: TOKEN });
    return w.run(
      Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.set(Scope.instance, GITHUB_APP, '{"id":1}');
        yield* setupSession("setup");
        const reply = yield* Effect.flatMap(Auth, (a) =>
          a.startManifest(withCookies("mp_session=setup"), { owner: "acme", organization: true }),
        );
        expect(reply).toMatchObject({ status: 500, body: "internal error" });
        expect(
          w.logs.some(
            (l) => l.includes("level=ERROR") && l.includes("the stored GitHub App does not parse"),
          ),
        ).toBe(true);
      }),
    );
  });

  it.effect("aCallbackAfterTheAppExistsMakesNoAppAtGitHubAndOffersNoSetup", () => {
    // A setup session another browser kept, and its callback, after the App was stored.
    const w = world({ hostedApp: false, setupToken: TOKEN, github });
    return w.run(
      Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.set(Scope.instance, GITHUB_APP, appJson({ ...app, slug: "mergeloop-first" }));
        yield* setupSession("setup");
        const auth = yield* Auth;
        const view = JSON.parse(bodyOf(yield* auth.session(withCookies("mp_session=setup"))));
        expect(view.setup_unlocked).toBe(false);
        const back = redirectOf(
          yield* auth.manifestCallback(
            withCookies("mp_session=setup", "mp_manifest=s"),
            params("code=c&state=s"),
          ),
        );
        expect(decodeURIComponent(back.location)).toContain("the GitHub App already exists");
        // The code was never traded: no second App was made on GitHub.
        expect(w.calls.length).toBe(0);
      }),
    );
  });

  it("aTokenGivenInMemoryMeetsTheSameRule", () => {
    const expected = (token: string) =>
      Effect.runSync(
        Effect.map(SetupToken, (t) => Option.isSome(t.expected)).pipe(
          Effect.provide(SetupToken.layerMemory(Option.some(Redacted.make(token)))),
        ),
      );
    expect(expected("admin")).toBe(false);
    expect(expected(`${"x".repeat(32)}\u007f`)).toBe(false);
    expect(expected(TOKEN)).toBe(true);
  });

  it.effect("anOwnerOfTheManifestIsAnAccountsName", () =>
    world({ hostedApp: false, setupToken: TOKEN }).run(
      Effect.gen(function* () {
        yield* setupSession("setup");
        const auth = yield* Auth;
        const make = (owner: string) =>
          auth.startManifest(withCookies("mp_session=setup"), { owner, organization: true });
        expect(statusOf(yield* make("octo_acme"))).toBe(200);
        expect(yield* make("a.b")).toMatchObject({ status: 400 });
      }),
    ),
  );

  it.effect("anEmptyStateIsRefusedInItsWordsWithoutAStoreRead", () => {
    let reads = 0;
    const w = world({
      hostedApp: false,
      setupToken: TOKEN,
      sessions: (s) => ({
        ...s,
        session: (h, now) =>
          Effect.suspend(() => {
            reads++;
            return s.session(h, now);
          }),
      }),
    });
    return w.run(
      Effect.gen(function* () {
        const back = redirectOf(
          yield* Effect.flatMap(Auth, (a) =>
            a.manifestCallback(
              withCookies("mp_session=setup", "mp_manifest=s"),
              params("code=c&state="),
            ),
          ),
        );
        expect(back).toEqual({
          location: "/?error=GitHub%20did%20not%20create%20the%20App",
          cookies: [],
        });
        expect(reads).toBe(0);
      }),
    );
  });
});
