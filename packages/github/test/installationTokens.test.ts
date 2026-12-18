// An installation's tokens, kept across requests (`InstallationTokens`): minted once and kept until
// near expiry, each installation's its own, an App replaced starting afresh, a 404 remembered a
// minute and no longer. Each property is a check run against the real cache and against wrong
// ones, which it must reject.
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import {
  App,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
  GONE_FOR,
  InstallationTokens,
  memoryTokens,
  RENEW_BEFORE,
  type TokensShape,
} from "../src/index.ts";

type Cache = InstallationTokens["Service"];

/** An App whose mints are counted, by installation: each a new token naming it and its count. */
const countingApp = (gone: ReadonlySet<number> = new Set()) => {
  const mints: Array<number> = [];
  const app = App.of({
    appId: 1,
    jwt: Effect.succeed(Redacted.make("jwt")),
    mint: (id) =>
      Effect.suspend(() => {
        mints.push(id);
        if (gone.has(id)) return Effect.fail(new GitHubNotFound({ what: `installation ${id}` }));
        const n = mints.filter((m) => m === id).length;
        return Effect.succeed({
          token: Redacted.make(`ghs_${id}_${n}`),
          expiresAt: "2099-01-01T00:00:00Z",
          expiresAtMs: Date.parse("2099-01-01T00:00:00Z"),
          granted: {
            repositorySelection: undefined,
            repositoryIds: undefined,
            permissions: undefined,
          },
        });
      }),
    get: () => Effect.die("unused"),
    botLogin: Effect.die("unused"),
  });
  return { app, mints };
};

const tokenOf = (cache: Cache, app: App["Service"], id: number, key = "app-1") =>
  Effect.flatMap(cache.of(app, key, id), (t) => Effect.map(t.token, Redacted.value));

/** Every property of the cache, as failures said; none for a right one. */
const check = (make: () => Cache) =>
  Effect.gen(function* () {
    const out: Array<string> = [];
    // Each installation's token its own, minted once across requests.
    {
      const cache = make();
      const { app, mints } = countingApp();
      for (let i = 0; i < 20; i++) {
        const one = yield* tokenOf(cache, app, 1);
        const two = yield* tokenOf(cache, app, 2);
        if (!one.startsWith("ghs_1_")) out.push(`installation 1 given ${one}`);
        if (!two.startsWith("ghs_2_")) out.push(`installation 2 given ${two}`);
      }
      if (mints.length !== 2) out.push(`${mints.length} mints for two installations`);
    }
    // Kept until RENEW_BEFORE its hour ends, then minted anew.
    {
      const cache = make();
      const { app, mints } = countingApp();
      yield* tokenOf(cache, app, 1);
      yield* TestClock.adjust(3_600_000 - RENEW_BEFORE - 1);
      yield* tokenOf(cache, app, 1);
      if (mints.length !== 1) out.push("minted again before its renewal");
      yield* TestClock.adjust(1);
      const renewed = yield* tokenOf(cache, app, 1);
      if (mints.length !== 2 || renewed !== "ghs_1_2") out.push("not renewed near its expiry");
    }
    // A token GitHub refused is forgotten; the next is minted.
    {
      const cache = make();
      const { app, mints } = countingApp();
      const t = yield* cache.of(app, "app-1", 1);
      const first = yield* t.token;
      yield* t.invalidate(first);
      yield* tokenOf(cache, app, 1);
      if (mints.length !== 2) out.push("a refused token kept");
    }
    // Another App, or the App with another key: none of the old one's tokens.
    {
      const cache = make();
      const { app, mints } = countingApp();
      yield* tokenOf(cache, app, 1, "app-1");
      const other = yield* tokenOf(cache, app, 1, "app-1 rotated");
      if (mints.length !== 2 || other !== "ghs_1_2") out.push("a token kept across Apps");
    }
    // An installation GitHub says does not exist: a minute taken at its word, then asked again.
    {
      const cache = make();
      const { app, mints } = countingApp(new Set([9]));
      for (let i = 0; i < 5; i++) {
        const r = yield* Effect.result(tokenOf(cache, app, 9));
        if (!(Result.isFailure(r) && r.failure._tag === "GitHubNotFound")) {
          out.push("a missing installation not answered 404");
        }
      }
      if (mints.length !== 1) out.push(`a missing installation asked ${mints.length} times`);
      yield* TestClock.adjust(GONE_FOR);
      yield* Effect.result(tokenOf(cache, app, 9));
      if (mints.length !== 2) out.push("a missing installation remembered past GONE_FOR");
    }
    return out;
  });

const real = () => Effect.runSync(Effect.provide(InstallationTokens, InstallationTokens.memory()));

/** Wrong: one token for the App, whichever installation asks. */
const keyedByAppOnly = (): Cache => {
  let kept: TokensShape | undefined;
  return InstallationTokens.of({
    app: (_key, make) => make,
    of: (app, _key, id) =>
      Effect.sync(() => {
        kept ??= memoryTokens(app, id);
        return kept;
      }),
  });
};

/** Wrong: a missing installation remembered for ever. */
const goneForever = (): Cache => {
  const inner = real();
  const gone = new Set<number>();
  return InstallationTokens.of({
    app: inner.app,
    of: (app, key, id) =>
      Effect.map(inner.of(app, key, id), (t) => ({
        ...t,
        token: gone.has(id)
          ? Effect.fail(new GitHubNotFound({ what: `installation ${id}` }))
          : Effect.tapError(t.token, (e) =>
              Effect.sync(() => {
                if (e._tag === "GitHubNotFound") gone.add(id);
              }),
            ),
      })),
  });
};

describe("an installation's tokens, kept", () => {
  it.effect("the cache holds every property", () =>
    Effect.gen(function* () {
      expect(yield* check(real)).toEqual([]);
    }),
  );

  it.effect("rejects a token kept across installations", () =>
    Effect.gen(function* () {
      expect(yield* check(keyedByAppOnly)).toContain("installation 2 given ghs_1_1");
    }),
  );

  it.effect("rejects a missing installation remembered for ever", () =>
    Effect.gen(function* () {
      expect(yield* check(goneForever)).toEqual([
        "a missing installation remembered past GONE_FOR",
      ]);
    }),
  );

  it.effect("holds at most its cap of installations: the oldest goes first", () =>
    Effect.gen(function* () {
      const cache = Effect.runSync(
        Effect.provide(InstallationTokens, InstallationTokens.memory(2)),
      );
      const { app, mints } = countingApp();
      for (const id of [1, 2, 3, 2, 1]) yield* tokenOf(cache, app, id);
      // 1 went when 3 came; 2 stayed.
      expect(mints).toEqual([1, 2, 3, 1]);
    }),
  );

  it.effect("the layer's tokens outlive a rebuild: the isolate's, not a request's", () =>
    Effect.gen(function* () {
      const layer = InstallationTokens.memory();
      const { app, mints } = countingApp();
      for (let i = 0; i < 3; i++) {
        yield* Effect.provide(
          Effect.flatMap(InstallationTokens, (c) => tokenOf(c, app, 1)),
          Layer.fresh(layer),
        );
      }
      expect(mints).toEqual([1]);
    }),
  );
});

describe("an installation's tokens, kept: what is used stays", () => {
  it.effect("past its cap, the least recently used goes, not the first kept", () =>
    Effect.gen(function* () {
      const cache = Effect.runSync(
        Effect.provide(InstallationTokens, InstallationTokens.memory(2)),
      );
      const { app, mints } = countingApp();
      // 1 used again after 2 came: 3 then pushes 2 out, and 1 is still kept.
      for (const id of [1, 2, 1, 3, 1, 2]) yield* tokenOf(cache, app, id);
      expect(mints).toEqual([1, 2, 3, 2]);
    }),
  );

  it.effect("a token refused after it was replaced: the new one is kept", () =>
    Effect.gen(function* () {
      const cache = real();
      const { app, mints } = countingApp();
      const t = yield* cache.of(app, "app-1", 1);
      const first = yield* t.token;
      yield* TestClock.adjust(3_600_000 - RENEW_BEFORE);
      const second = yield* t.token;
      expect(Redacted.value(second)).toBe("ghs_1_2");
      // A request that still held the first is refused with it, and says so.
      yield* t.invalidate(first);
      expect(Redacted.value(yield* t.token)).toBe("ghs_1_2");
      expect(mints).toEqual([1, 1]);
    }),
  );

  it.effect("only GitHub's 404 is remembered: a 500, a 429 or a 403 is asked again", () =>
    Effect.gen(function* () {
      for (const failure of [
        new GitHubFailed({ reason: "POST /app/installations/1/access_tokens: 500" }),
        new GitHubRateLimited({ until: DateTime.makeUnsafe(0) }),
        new GitHubFailed({ reason: "POST /app/installations/1/access_tokens: 403 suspended" }),
      ]) {
        const cache = real();
        let asked = 0;
        const app = App.of({
          appId: 1,
          jwt: Effect.succeed(Redacted.make("jwt")),
          mint: () =>
            Effect.suspend(() => {
              asked++;
              return Effect.fail(failure);
            }),
          get: () => Effect.die("unused"),
          botLogin: Effect.die("unused"),
        });
        const t = yield* cache.of(app, "app-1", 1);
        const r1 = yield* Effect.result(t.token);
        const r2 = yield* Effect.result(t.token);
        expect([failure._tag, asked]).toEqual([failure._tag, 2]);
        expect(Result.isFailure(r2) && r2.failure._tag).toBe(failure._tag);
        expect(Result.isFailure(r1) && r1.failure._tag).not.toBe("GitHubNotFound");
      }
    }),
  );
});

describe("the App, kept", () => {
  it.effect("made once for its key; another key, another App, its tokens apart", () =>
    Effect.gen(function* () {
      const cache = real();
      let made = 0;
      const make = (appId: number) =>
        Effect.sync(() => {
          made++;
          return App.of({ ...countingApp().app, appId });
        });
      const a1 = yield* cache.app("key-1", make(1));
      const a2 = yield* cache.app("key-1", make(1));
      expect(a1).toBe(a2);
      expect(made).toBe(1);
      const b = yield* cache.app("key-2", make(2));
      expect(b.appId).toBe(2);
      expect(made).toBe(2);
      // A failed make is not kept: the next asks again.
      const failed = yield* Effect.result(cache.app("key-3", Effect.fail("no key")));
      expect(Result.isFailure(failed)).toBe(true);
      yield* cache.app("key-3", make(3));
      expect(made).toBe(3);
    }),
  );
});
