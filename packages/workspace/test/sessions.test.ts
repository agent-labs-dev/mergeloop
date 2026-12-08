// Ported from the session, login code and consent tests of `Store` in `crates/store/src/lib.rs`,
// in milliseconds where they used seconds.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type Consent, type LoginCode, type Session, Sessions } from "../src/Sessions.ts";
import { exec, Services } from "./support.ts";

const sealed = { nonce: Uint8Array.of(1), ciphertext: Uint8Array.of(2) };

const setup = (expiresAt: number): Session => ({
  kind: { _tag: "Setup" },
  expiresAt,
  checkedAt: 0,
  github: Option.none(),
});

const tokens = Effect.map(exec("SELECT token_hash FROM sessions ORDER BY token_hash"), (rows) =>
  rows.map((r) => r.token_hash),
);

describe("Sessions", () => {
  it.effect("onlyExpiredSessionsAreDeleted", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      yield* s.create("old", setup(100));
      yield* s.create("live", setup(300));
      expect(yield* s.deleteExpired(200)).toBe(1);
      expect(yield* tokens).toEqual(["live"]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("sessionsExpire", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      const now = 10_000_000;
      const live: Session = {
        kind: { _tag: "User", login: "ada", avatarUrl: "a", installations: [1, 2] },
        expiresAt: now + 60_000,
        checkedAt: now,
        github: Option.some(sealed),
      };
      yield* s.create("a", live);
      yield* s.create("b", setup(now - 3_600_000));
      expect(yield* s.session("a", now)).toEqual(Option.some(live));
      expect(yield* s.session("b", now)).toEqual(Option.none());
      // The instant it expires, it has.
      expect(yield* s.session("a", now + 60_000)).toEqual(Option.none());
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aLoginCodeWorksOnceAndTakesItsSessionWhenItExpires", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      const code = (tokenHash: string): LoginCode => ({
        tokenHash,
        challenge: "ch",
        token: sealed,
        expiresAt: 100,
      });
      yield* s.create("taken", setup(10_000));
      yield* s.create("left", setup(10_000));
      yield* s.createLoginCode("c1", code("taken"));
      yield* s.createLoginCode("c2", code("left"));
      expect(yield* s.takeLoginCode("c1", 50)).toEqual(Option.some(code("taken")));
      expect(yield* s.takeLoginCode("c1", 50)).toEqual(Option.none());
      // Nobody took c2 in time: it and its session go.
      expect(yield* s.deleteExpired(100)).toBe(1);
      expect(yield* tokens).toEqual(["taken"]);
      expect(yield* s.takeLoginCode("c2", 50)).toEqual(Option.none());
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aConsentIsForItsBrowserAnsweredOnceAndTakesItsSessionWhenItExpires", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      const consent = (tokenHash: string): Consent => ({
        browserHash: "b",
        tokenHash,
        token: sealed,
        client: "{}",
        login: "ana",
        expiresAt: 100,
      });
      yield* s.create("answered", setup(10_000));
      yield* s.create("left", setup(10_000));
      yield* s.createConsent("r1", consent("answered"));
      yield* s.createConsent("r2", consent("left"));
      // Another browser's, or past its time: nothing.
      expect(yield* s.consent("r1", "other", 50)).toEqual(Option.none());
      expect(yield* s.takeConsent("r1", "other", 50)).toEqual(Option.none());
      expect(yield* s.consent("r1", "b", 100)).toEqual(Option.none());
      expect(yield* s.consent("r1", "b", 50)).toEqual(Option.some(consent("answered")));
      expect(yield* s.takeConsent("r1", "b", 50)).toEqual(Option.some(consent("answered")));
      expect(yield* s.takeConsent("r1", "b", 50)).toEqual(Option.none());
      // Nobody answered r2 in time, and a late answer does not take it: it and its session go.
      expect(yield* s.takeConsent("r2", "b", 100)).toEqual(Option.none());
      expect(yield* s.deleteExpired(100)).toBe(1);
      expect(yield* tokens).toEqual(["answered"]);
      expect(yield* s.consent("r2", "b", 50)).toEqual(Option.none());
    }).pipe(Effect.provide(Services)),
  );

  it.effect("oneRequestAtATimeChecksASession", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      const now = 1_000_000;
      const session: Session = {
        kind: { _tag: "User", login: "ada", avatarUrl: "", installations: [1] },
        expiresAt: now + 60_000,
        checkedAt: 0,
        github: Option.none(),
      };
      yield* s.create("a", session);
      expect(yield* s.claimCheck("a", now, now + 30_000)).toBe(true);
      expect(yield* s.claimCheck("a", now + 1_000, now + 31_000)).toBe(false);
      // A check that never finished lets go when its hold runs out.
      expect(yield* s.claimCheck("a", now + 30_000, now + 60_000)).toBe(true);

      const checked: Session = {
        ...session,
        kind: { _tag: "User", login: "ada", avatarUrl: "", installations: [1, 2] },
        checkedAt: now,
        expiresAt: now + 3_600_000,
      };
      yield* s.update("a", checked);
      expect(yield* s.session("a", now)).toEqual(Option.some(checked));
      // Saving keeps the hold.
      expect(yield* s.claimCheck("a", now + 31_000, now + 61_000)).toBe(false);
    }).pipe(Effect.provide(Services)),
  );

  // New.

  it.effect("theSessionCheckIsWonExactlyOnceInTheSameMillisecond", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      yield* s.create("a", setup(10_000));
      // Racing requests whose clocks read the same: one wins, whichever runs first.
      const won = yield* Effect.all(
        Array.from({ length: 8 }, () => s.claimCheck("a", 500, 1_500)),
        { concurrency: "unbounded" },
      );
      expect(won.filter((w) => w).length).toBe(1);
      // No session: nobody wins.
      expect(yield* s.claimCheck("missing", 500, 1_500)).toBe(false);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("anExpiredLoginCodeIsNotTakenAndLeavesWithItsSession", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      yield* s.create("t", setup(10_000));
      yield* s.createLoginCode("c", {
        tokenHash: "t",
        challenge: "ch",
        token: sealed,
        expiresAt: 100,
      });
      // Differs on purpose from Postgres, which deleted it here and left its session behind.
      expect(yield* s.takeLoginCode("c", 100)).toEqual(Option.none());
      expect(yield* s.deleteExpired(100)).toBe(1);
      expect(yield* tokens).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aSessionWithoutAGithubTokenAndOneDeleted", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      yield* s.create("a", setup(10_000));
      expect(Option.map(yield* s.session("a", 0), (x) => x.github)).toEqual(
        Option.some(Option.none()),
      );
      yield* s.delete("a");
      expect(yield* s.session("a", 0)).toEqual(Option.none());
    }).pipe(Effect.provide(Services)),
  );
});
