// Ported from the session, login code and consent tests of `Store` in `crates/store/src/lib.rs`,
// in milliseconds where they used seconds.
import { describe, expect, it } from "@effect/vitest";
import type { StoreError } from "@mergeloop/store/errors";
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
      expect(yield* s.deleteExpired(200, 100)).toMatchObject({ sessions: 1, remaining: 0 });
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

  it.effect("aUsersGitHubIdIsKeptWithTheirSession", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      const now = 10_000_000;
      const user = (userId?: number): Session => ({
        kind: {
          _tag: "User",
          login: "Ada",
          avatarUrl: "a",
          installations: [1],
          ...(userId === undefined ? {} : { userId }),
        },
        expiresAt: now + 60_000,
        checkedAt: now,
        github: Option.none(),
      });
      yield* s.create("with", user(7001));
      yield* s.create("without", user());
      expect(yield* s.session("with", now)).toEqual(Option.some(user(7001)));
      expect(yield* s.session("without", now)).toEqual(Option.some(user()));
      // An update gains the id; one with none keeps the id the session has.
      yield* s.update("without", user(7001));
      expect(yield* s.session("without", now)).toEqual(Option.some(user(7001)));
      yield* s.update("with", user());
      expect(yield* s.session("with", now)).toEqual(Option.some(user(7001)));
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aSignInIsUsedOnceWhileItLastsAndItsMarkIsSweptAfter", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      expect(yield* s.useSignIn("a", 200, 100)).toBe(true);
      expect(yield* s.useSignIn("a", 200, 150)).toBe(false);
      expect(yield* s.useSignIn("b", 300, 150)).toBe(true);
      // Past its expiry, the next use of any sign-in sweeps its mark away.
      yield* s.useSignIn("c", 900, 250);
      expect(
        (yield* exec("SELECT state_hash FROM sign_ins ORDER BY state_hash")).map(
          (r) => r.state_hash,
        ),
      ).toEqual(["b", "c"]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("signInsArePrunedByTheirExpiryIndexSixteenAUse", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      for (let i = 0; i < 40; i++) yield* s.useSignIn(`old${i}`, 100 + i, 50);
      yield* s.useSignIn("new", 900, 500);
      // One use: sixteen expired marks swept, the new one kept.
      expect((yield* exec("SELECT count(*) AS n FROM sign_ins"))[0]?.n).toBe(40 - 16 + 1);
      const plan = yield* exec(
        "EXPLAIN QUERY PLAN SELECT rowid FROM sign_ins WHERE expires_at <= 500 LIMIT 16",
      );
      expect(JSON.stringify(plan)).toContain("sign_ins_expires_at");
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
      expect(yield* s.takeLoginCode("c1", 50)).toEqual({ _tag: "Taken", value: code("taken") });
      expect(yield* s.takeLoginCode("c1", 50)).toEqual({ _tag: "Missing" });
      // Nobody took c2 in time: it and its session go.
      // The code goes too, and is counted.
      expect(yield* s.deleteExpired(100, 100)).toEqual({
        sessions: 1,
        codes: 1,
        consents: 0,
        deleted: 2,
        remaining: 0,
      });
      expect(yield* tokens).toEqual(["taken"]);
      expect(yield* s.takeLoginCode("c2", 50)).toEqual({ _tag: "Missing" });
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
      expect(yield* s.takeConsent("r1", "other", 50)).toEqual({ _tag: "Missing" });
      expect(yield* s.consent("r1", "b", 100)).toEqual(Option.none());
      expect(yield* s.consent("r1", "b", 50)).toEqual(Option.some(consent("answered")));
      expect(yield* s.takeConsent("r1", "b", 50)).toEqual({
        _tag: "Taken",
        value: consent("answered"),
      });
      expect(yield* s.takeConsent("r1", "b", 50)).toEqual({ _tag: "Missing" });
      // Nobody answered r2 in time, and a late answer does not take it: it and its session go.
      // Differs on purpose: the late answer is final, and takes the request and its session
      // itself, where Postgres left both for `delete_expired_sessions`.
      expect(yield* s.takeConsent("r2", "b", 100)).toEqual({ _tag: "Expired" });
      expect(yield* s.deleteExpired(100, 100)).toMatchObject({ sessions: 0, remaining: 0 });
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

  it.effect("aTakeIsFinalWhateverTheClockOfTheWorkerThatTriesNext", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      const code = { tokenHash: "t", challenge: "ch", token: sealed, expiresAt: 100 };
      yield* s.create("t", setup(10_000));
      yield* s.createLoginCode("c", code);
      // One Worker's clock says it expired; another's, a little behind, retries.
      expect(yield* s.takeLoginCode("c", 100)).toEqual({ _tag: "Expired" });
      expect(yield* s.takeLoginCode("c", 99)).toEqual({ _tag: "Missing" });
      expect(yield* tokens).toEqual([]);
      // The same for a consent.
      yield* s.create("u", setup(10_000));
      yield* s.createConsent("r", {
        browserHash: "b",
        tokenHash: "u",
        token: sealed,
        client: "{}",
        login: "ana",
        expiresAt: 100,
      });
      expect(yield* s.takeConsent("r", "b", 100)).toEqual({ _tag: "Expired" });
      expect(yield* s.takeConsent("r", "b", 99)).toEqual({ _tag: "Missing" });
      expect(yield* tokens).toEqual([]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("anotherBrowsersTakeChangesNothing", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      yield* s.create("u", setup(10_000));
      yield* s.createConsent("r", {
        browserHash: "b",
        tokenHash: "u",
        token: sealed,
        client: "{}",
        login: "ana",
        expiresAt: 100,
      });
      expect(yield* s.takeConsent("r", "other", 200)).toEqual({ _tag: "Missing" });
      expect(yield* tokens).toEqual(["u"]);
      expect(Option.isSome(yield* s.consent("r", "b", 50))).toBe(true);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aSessionExpiresAtItsExpiryExactly", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      yield* s.create("a", setup(100));
      expect(yield* s.deleteExpired(99, 10)).toMatchObject({ sessions: 0, remaining: 0 });
      expect(yield* s.deleteExpired(100, 10)).toMatchObject({ sessions: 1, remaining: 0 });
    }).pipe(Effect.provide(Services)),
  );

  it.effect("theExpirySweepIsBounded", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      for (let i = 0; i < 5; i++) yield* s.create(`s${i}`, setup(100));
      expect(yield* s.deleteExpired(100, 2)).toMatchObject({ sessions: 2, remaining: 3 });
      expect(yield* s.deleteExpired(100, 2)).toMatchObject({ sessions: 2, remaining: 1 });
      expect(yield* s.deleteExpired(100, 2)).toMatchObject({ sessions: 1, remaining: 0 });
    }).pipe(Effect.provide(Services)),
  );

  it.effect("timesAreValidatedAndAClaimMustHoldIntoTheFuture", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      yield* s.create("a", setup(10_000));
      const refused: ReadonlyArray<Effect.Effect<unknown, StoreError>> = [
        s.session("a", -1),
        s.session("a", 1.5),
        s.claimCheck("a", 100, 100),
        s.claimCheck("a", 100, 50),
        s.claimCheck("a", -5, 10),
        s.takeLoginCode("c", -1),
        s.takeConsent("r", "b", 0.5),
        s.consent("r", "b", -1),
        s.deleteExpired(100, -1),
        s.create("b", setup(-1)),
        s.update("a", { ...setup(10), checkedAt: 0.5 }),
      ];
      for (const call of refused) expect((yield* Effect.flip(call))._tag).toBe("StoreError");
      // None of them held the session.
      expect(yield* s.claimCheck("a", 100, 200)).toBe(true);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aUserSessionWithoutItsLoginIsRefused", () =>
    Effect.gen(function* () {
      // The table refuses it.
      const insert = exec(
        "INSERT INTO sessions (token_hash, kind, login, avatar_url, expires_at) VALUES ('t', 'user', NULL, 'a', 100)",
      );
      expect((yield* Effect.flip(insert))._tag).toBe("SqlError");
      // And a row from before the check reads as an error, as in Rust, not an empty login.
      yield* exec("PRAGMA ignore_check_constraints = ON");
      yield* exec(
        "INSERT INTO sessions (token_hash, kind, login, avatar_url, expires_at) VALUES ('t', 'user', NULL, NULL, 100)",
      );
      const read = yield* Effect.flip((yield* Sessions).session("t", 0));
      expect(read.message).toContain("without its login");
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

  it.effect("aSessionIsDeletedForItsSealOnlyWhileItStillHoldsThatSeal", () =>
    Effect.gen(function* () {
      const s = yield* Sessions;
      const user = (
        github: Option.Option<{ nonce: Uint8Array; ciphertext: Uint8Array }>,
      ): Session => ({
        kind: { _tag: "User", login: "ada", avatarUrl: "", installations: [1] },
        expiresAt: 1_000_000,
        checkedAt: 0,
        github,
      });
      const first = { nonce: Uint8Array.of(1, 2), ciphertext: Uint8Array.of(3, 4) };
      const winner = { nonce: Uint8Array.of(9, 2), ciphertext: Uint8Array.of(3, 4) };
      yield* s.create("a", user(Option.some(first)));
      // Another holder wrote its seal: the one given is no longer there, and nothing goes.
      yield* s.update("a", user(Option.some(winner)));
      expect(yield* s.deleteIfSealed("a", Option.some(first))).toBe(false);
      expect(Option.isSome(yield* s.session("a", 0))).toBe(true);
      // A seal that differs in its ciphertext alone is another seal.
      expect(
        yield* s.deleteIfSealed(
          "a",
          Option.some({ nonce: winner.nonce, ciphertext: Uint8Array.of(3, 5) }),
        ),
      ).toBe(false);
      expect(yield* s.deleteIfSealed("a", Option.none())).toBe(false);
      // The seal it holds: gone, once.
      expect(yield* s.deleteIfSealed("a", Option.some(winner))).toBe(true);
      expect(yield* s.session("a", 0)).toEqual(Option.none());
      expect(yield* s.deleteIfSealed("a", Option.some(winner))).toBe(false);
      // A session without a token, for none.
      yield* s.create("b", user(Option.none()));
      expect(yield* s.deleteIfSealed("b", Option.some(first))).toBe(false);
      expect(yield* s.deleteIfSealed("b", Option.none())).toBe(true);
      // Another session's seal deletes nothing of this one's.
      yield* s.create("c", user(Option.some(first)));
      expect(yield* s.deleteIfSealed("d", Option.some(first))).toBe(false);
      expect(Option.isSome(yield* s.session("c", 0))).toBe(true);
    }).pipe(Effect.provide(Services)),
  );
});
