// The hourly check as sequences in time: one refresh per session, by construction. Every step
// from the claim to the last write is bounded by one budget counted from the claim, and the hold
// is four budgets, so a holder is done long before another may claim. A session is deleted for
// a refused token only if the store still holds that token.
//
// Time moves only on the test clock, and only after a fake has said its wait began: GitHub's
// calls and the store's are held by gates the test opens, never by sleeps, so no outcome depends
// on how fast the machine runs.
import { describe, expect, it } from "@effect/vitest";
import { User } from "@mergeloop/github";
import { Vault } from "@mergeloop/vault";
import { type Session, Sessions } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { Auth } from "../src/Auth.ts";
import {
  CHECK_DEADLINE,
  CHECK_HOLD,
  PREP_BOUND,
  RECHECK,
  REFRESH_BOUND,
  SAVE_BOUND,
} from "../src/constants.ts";
import { hash } from "../src/crypto.ts";
import { deadline } from "../src/sessions.ts";
import {
  type Call,
  gate,
  type Scripted,
  session,
  stored,
  storeGate,
  T0,
  T0_SECS,
  userToken,
  withCookies,
  world,
} from "./support.ts";

const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];

/** A session due its check, whose token expires before the next one: it refreshes first. */
const due = () =>
  session("tok", {
    checkedAt: T0 - RECHECK,
    github: userToken("ghu_old", T0_SECS + 1800, "ghr_old"),
  });

const caller = Effect.flatMap(Auth, (a) => a.caller(withCookies("mp_session=tok")));

const isRefresh = (_: string, url: string) => url.endsWith("/login/oauth/access_token");

/** The access token the store holds for `tok`. */
const storedAccess = Effect.gen(function* () {
  const s = Option.getOrThrow(yield* stored("tok", T0));
  const vault = yield* Vault;
  const opened = yield* vault.open(`session/${yield* hash("tok")}`, Option.getOrThrow(s.github));
  return JSON.parse(Redacted.value(opened.value)).access_token as string;
});

describe("the check's budget", () => {
  it("theHoldIsFourBudgetsAndARefreshLeavesItsSaveTime", () => {
    expect(CHECK_HOLD).toBe(4 * CHECK_DEADLINE);
    expect(SAVE_BOUND).toBeLessThan(CHECK_DEADLINE);
  });

  it.effect("aSlowRefreshEndsWhileItsSaveStillFits", () => {
    const held = gate(isRefresh);
    const w = world({
      before: held.before,
      github: (call: Call) =>
        isRefresh(call.method, call.url)
          ? ok({ access_token: "ghu_new", expires_in: 28800, refresh_token: "ghr_new" })
          : ok({ installations: [] }),
    });
    return w.run(
      Effect.gen(function* () {
        yield* due();
        const first = yield* Effect.forkChild(caller);
        yield* held.begun;
        // The refresh is given up at its call's own timeout, 30 s.
        yield* TestClock.adjust(30_000);
        expect((yield* Fiber.join(first))._tag).toBe("User");
        expect(yield* storedAccess).toBe("ghu_old");
      }),
    );
  });

  it.effect("aSlowReadAfterTheClaimIsInsideTheBudget", () => {
    // The read of the session after the claim is the check's: slow, it uses up the budget, not
    // the hold.
    const held = storeGate();
    let reads = 0;
    const w = world({
      github: () => ok({ installations: [] }),
      sessions: (s) => ({
        ...s,
        // Counted as it runs: one effect may be run more than once.
        session: (tokenHash, now) =>
          Effect.suspend(() => {
            reads++;
            return reads === 2
              ? Effect.andThen(held.hold, s.session(tokenHash, now))
              : s.session(tokenHash, now);
          }),
      }),
    });
    return w.run(
      Effect.gen(function* () {
        yield* due();
        const first = yield* Effect.forkChild(caller);
        yield* held.begun;
        yield* TestClock.adjust(5_000);
        expect((yield* Fiber.join(first))._tag).toBe("User");
        expect(w.calls.length).toBe(0);
      }),
    );
  });

  it.effect("aSaveThatCannotBeMadeInTimeEndsTheSessionAtTheNextCheckAndNoMore", () => {
    // GitHub refreshes at once, and the store does not take the save within the budget: the new
    // token is lost, the old one spent. The next check finds the old one refused; the store still
    // holds it, so the session ends. It ends: nothing loops.
    const held = storeGate();
    let spent = false;
    let saves = 0;
    const w = world({
      github: (call: Call) => {
        if (isRefresh(call.method, call.url)) {
          if (spent) return ok({ error: "bad_refresh_token", error_description: "x" });
          spent = true;
          return ok({ access_token: "ghu_new", expires_in: 28800, refresh_token: "ghr_new" });
        }
        return ok({ installations: [] });
      },
      sessions: (s) => ({
        ...s,
        update: (tokenHash, next) =>
          Effect.suspend(() => {
            saves++;
            return saves === 1
              ? Effect.andThen(held.hold, s.update(tokenHash, next))
              : s.update(tokenHash, next);
          }),
      }),
    });
    return w.run(
      Effect.gen(function* () {
        yield* due();
        const first = yield* Effect.forkChild(caller);
        yield* held.begun;
        yield* TestClock.adjust(5_000);
        expect((yield* Fiber.join(first))._tag).toBe("User");
        expect(yield* storedAccess).toBe("ghu_old");
        // After the hold, the next request checks: refused, and the session ends.
        yield* TestClock.adjust(CHECK_HOLD);
        const ended = yield* Effect.flip(caller);
        expect(ended._tag === "AuthRefused" && ended.status).toBe(401);
        expect(Option.isNone(yield* stored("tok", T0 + CHECK_DEADLINE + CHECK_HOLD))).toBe(true);
        const asked = w.calls.length;
        yield* Effect.flip(caller);
        expect(w.calls.length).toBe(asked);
      }),
    );
  });

  it.effect("noOtherIsolateMayClaimWhileTheHolderCanStillWrite", () =>
    // The claim is the store's: `checking_until <= now`, each isolate's own `now`. The holder's
    // refresh and save end at most `CHECK_DEADLINE` after its claim; an isolate whose clock runs
    // 119 s ahead, asking just before then, is refused.
    world().run(
      Effect.gen(function* () {
        yield* due();
        const sessions = yield* Sessions;
        const h = yield* hash("tok");
        expect(yield* sessions.claimCheck(h, T0, T0 + CHECK_HOLD)).toBe(true);
        const skew = 119_000;
        expect(
          yield* sessions.claimCheck(
            h,
            T0 + CHECK_DEADLINE - 1 + skew,
            T0 + CHECK_DEADLINE + skew + CHECK_HOLD,
          ),
        ).toBe(false);
        // Past three budgets of skew, the hold can no longer promise it.
        expect(CHECK_HOLD - CHECK_DEADLINE).toBe(120_000);
      }),
    ),
  );
});

describe("the budget's bounds", () => {
  it("isItsStepsSumAndTheHoldFourTimesIt", () => {
    expect(REFRESH_BOUND).toBe(User.USER_CALL_TIMEOUT_MS);
    expect([PREP_BOUND, REFRESH_BOUND, SAVE_BOUND]).toEqual([5_000, 30_000, 5_000]);
    expect(CHECK_DEADLINE).toBe(40_000);
    expect(CHECK_HOLD).toBe(160_000);
  });

  it.effect("aStepBegunAtItsInstantIsRefusedAndOneBeforeItRuns", () =>
    Effect.gen(function* () {
      const spent = yield* deadline(0);
      expect((yield* Effect.flip(spent.within(Effect.succeed(1))))._tag).toBe("AuthInternal");
      const open = yield* deadline(1);
      expect(yield* open.within(Effect.succeed(1))).toBe(1);
    }),
  );

  it.effect("aDeadlineFiresWhenTheWallClockStandsStill", () =>
    // A request fixes its wall clock (the Worker's `oneClock`): a bound measured on it would
    // give every step its whole bound again. Two four-second steps under five seconds: the
    // second is cut at five.
    Effect.gen(function* () {
      const test = yield* Effect.withFiber((f) =>
        Effect.succeed(f.getRef(Clock.Clock) as TestClock.TestClock),
      );
      const frozen: Clock.Clock = {
        currentTimeMillisUnsafe: () => T0,
        currentTimeMillis: Effect.succeed(T0),
        currentTimeNanosUnsafe: () => BigInt(T0) * 1_000_000n,
        currentTimeNanos: Effect.succeed(BigInt(T0) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => test.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: test.monotonicTimeNanos,
        sleep: (d) => test.sleep(d),
      };
      const steps = Effect.gen(function* () {
        const prep = yield* deadline(PREP_BOUND);
        yield* prep.within(Effect.sleep("4 seconds"));
        return yield* Effect.result(prep.within(Effect.sleep("4 seconds")));
      }).pipe(Effect.provideService(Clock.Clock, frozen));
      const fiber = yield* Effect.forkChild(steps);
      // Past both steps' ends: a bound that restarts would let the second finish at eight.
      yield* TestClock.adjust("4 seconds");
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("4 seconds");
      const second = yield* Fiber.join(fiber);
      expect(second._tag).toBe("Failure");
    }),
  );

  it.effect("aRefreshAnsweredAtTenSecondsIsSaved", () => {
    // The review's: under round 3's budget a refresh answered at 10.1 s was spent and lost.
    const held = gate(isRefresh);
    const w = world({
      before: held.before,
      github: (call: Call) =>
        isRefresh(call.method, call.url)
          ? ok({ access_token: "ghu_new", expires_in: 28800, refresh_token: "ghr_new" })
          : ok({ installations: [] }),
    });
    return w.run(
      Effect.gen(function* () {
        yield* due();
        const first = yield* Effect.forkChild(caller);
        yield* held.begun;
        yield* TestClock.adjust(10_100);
        yield* held.release;
        const c = yield* Fiber.join(first);
        expect(Redacted.value(yield* c.githubToken)).toBe("ghu_new");
        expect(yield* storedAccess).toBe("ghu_new");
      }),
    );
  });

  it.effect("aSaveHasItsFiveSeconds", () => {
    const held = storeGate();
    let saves = 0;
    const w = world({
      github: (call: Call) =>
        isRefresh(call.method, call.url)
          ? ok({ access_token: "ghu_new", expires_in: 28800, refresh_token: "ghr_new" })
          : ok({ installations: [] }),
      sessions: (s) => ({
        ...s,
        update: (tokenHash, next) =>
          Effect.suspend(() => {
            saves++;
            return saves === 1
              ? Effect.andThen(held.hold, s.update(tokenHash, next))
              : s.update(tokenHash, next);
          }),
      }),
    });
    return w.run(
      Effect.gen(function* () {
        yield* due();
        const first = yield* Effect.forkChild(caller);
        yield* held.begun;
        yield* TestClock.adjust(4_999);
        yield* held.release;
        yield* Fiber.join(first);
        expect(yield* storedAccess).toBe("ghu_new");
      }),
    );
  });

  it.effect("aSlowClaimEndsWithinFiveSecondsAndChecksNothing", () => {
    const held = storeGate();
    const w = world({
      github: () => ok({ installations: [] }),
      sessions: (s) => ({
        ...s,
        claimCheck: (h, now, until) => Effect.andThen(held.hold, s.claimCheck(h, now, until)),
      }),
    });
    return w.run(
      Effect.gen(function* () {
        yield* due();
        const first = yield* Effect.forkChild(caller);
        yield* held.begun;
        yield* TestClock.adjust(5_000);
        expect((yield* Fiber.join(first))._tag).toBe("User");
        expect(w.calls.length).toBe(0);
      }),
    );
  });

  it.effect("aUserOfTheMostPagesOfInstallationsCompletesPastTheHold", () => {
    // The review's: a user whose installations take longer to read than the hold lasts. The
    // reads spend nothing: they finish, at the page cap, the hold long gone.
    const PAGES = User.MAX_INSTALLATION_PAGES;
    // Each page's wait: together longer than the hold.
    const STEP = Math.ceil(CHECK_HOLD / PAGES) + 1_000;
    const begun = Array.from({ length: PAGES + 1 }, () => Deferred.makeUnsafe<void>());
    const release = Array.from({ length: PAGES + 1 }, () => Deferred.makeUnsafe<void>());
    const pageOf = (url: string) => Number(new URL(url).searchParams.get("page"));
    const w = world({
      before: (_, url) => {
        if (!url.includes("/user/installations?")) return Effect.void;
        const p = pageOf(url);
        return Effect.andThen(
          Deferred.succeed(begun[p] as Deferred.Deferred<void>, undefined),
          Deferred.await(release[p] as Deferred.Deferred<void>),
        );
      },
      github: (call: Call) => {
        const p = pageOf(call.url);
        const n = p < PAGES ? 100 : 7;
        return ok({
          total_count: (PAGES - 1) * 100 + 7,
          installations: Array.from({ length: n }, (_, i) => ({
            id: p * 1000 + i,
            account: { login: `a${p}-${i}` },
          })),
        });
      },
    });
    return w.run(
      Effect.gen(function* () {
        yield* session("tok", {
          checkedAt: T0 - RECHECK,
          github: userToken("ghu_x", T0_SECS + 8 * 3600),
          userId: 4200,
        });
        const first = yield* Effect.forkChild(caller);
        for (let p = 1; p <= PAGES; p++) {
          yield* Deferred.await(begun[p] as Deferred.Deferred<void>);
          yield* TestClock.adjust(STEP);
          yield* Deferred.succeed(release[p] as Deferred.Deferred<void>, undefined);
        }
        const c = yield* Fiber.join(first);
        expect(c._tag === "User" && c.signedIn.installations.length).toBe((PAGES - 1) * 100 + 7);
        const s = Option.getOrThrow(yield* stored("tok", T0 + PAGES * STEP));
        expect(s.checkedAt).toBe(T0);
        expect(PAGES * STEP).toBeGreaterThan(CHECK_HOLD);
      }),
    );
  });

  it.effect("aCheckPastItsHoldNeverOverwritesATokenAnotherSaved", () => {
    // This check reads six pages of installations, 29 s each, past the hold; meanwhile another
    // check refreshed and saved its token. This one's last write would put back the token GitHub
    // just retired: it defers to the store's instead.
    const PAGES = 6;
    const begun = Array.from({ length: PAGES + 1 }, () => Deferred.makeUnsafe<void>());
    const release = Array.from({ length: PAGES + 1 }, () => Deferred.makeUnsafe<void>());
    const pageOf = (url: string) => Number(new URL(url).searchParams.get("page"));
    const w = world({
      before: (_, url) => {
        if (!url.includes("/user/installations?")) return Effect.void;
        const p = pageOf(url);
        return Effect.andThen(
          Deferred.succeed(begun[p] as Deferred.Deferred<void>, undefined),
          Deferred.await(release[p] as Deferred.Deferred<void>),
        );
      },
      github: (call: Call) => {
        const p = pageOf(call.url);
        return ok({
          installations: Array.from({ length: p < PAGES ? 100 : 1 }, (_, i) => ({
            id: p * 1000 + i,
            account: { login: `a${p}-${i}` },
          })),
        });
      },
    });
    return w.run(
      Effect.gen(function* () {
        yield* session("tok", {
          checkedAt: T0 - RECHECK,
          github: userToken("ghu_x", T0_SECS + 8 * 3600),
        });
        const first = yield* Effect.forkChild(caller);
        for (let p = 1; p <= PAGES; p++) {
          yield* Deferred.await(begun[p] as Deferred.Deferred<void>);
          yield* TestClock.adjust(29_000);
          if (p === PAGES) {
            const vault = yield* Vault;
            const sessions = yield* Sessions;
            const h = yield* hash("tok");
            const s = Option.getOrThrow(yield* sessions.session(h, T0));
            yield* sessions.update(h, {
              ...s,
              github: Option.some(
                yield* vault.seal(
                  `session/${h}`,
                  Schema.encodeSync(Schema.fromJsonString(User.UserToken))(
                    userToken("ghu_other", T0_SECS + 8 * 3600, "ghr_other"),
                  ),
                ),
              ),
            });
          }
          yield* Deferred.succeed(release[p] as Deferred.Deferred<void>, undefined);
        }
        expect((yield* Fiber.join(first))._tag).toBe("User");
        expect(PAGES * 29_000).toBeGreaterThan(CHECK_HOLD);
        expect(yield* storedAccess).toBe("ghu_other");
      }),
    );
  });

  it.effect("aRefusalDeletesBySealOfTheReadAfterTheClaim", () => {
    // The session read first was stale; the read after the claim found another seal, the one
    // GitHub then refuses. That seal, the store's, is the one the delete is conditioned on.
    let stale: Option.Option<Session> = Option.none();
    const w = world({
      github: () => ok({ error: "bad_refresh_token", error_description: "x" }),
      sessions: (s) => ({
        ...s,
        session: (tokenHash, now) =>
          Effect.suspend(() =>
            Option.match(stale, {
              onNone: () => s.session(tokenHash, now),
              onSome: (snapshot) => {
                stale = Option.none();
                return Effect.succeed(Option.some(snapshot));
              },
            }),
          ),
      }),
    });
    return w.run(
      Effect.gen(function* () {
        yield* due();
        const vault = yield* Vault;
        const sessions = yield* Sessions;
        const h = yield* hash("tok");
        const current = Option.getOrThrow(yield* sessions.session(h, T0));
        stale = Option.some({
          ...current,
          github: Option.some(yield* vault.seal(`session/${h}`, "an older seal")),
        });
        yield* Effect.flip(caller);
        expect(Option.isNone(yield* stored("tok"))).toBe(true);
      }),
    );
  });
});

describe("a refused token", () => {
  it.effect("deletesTheSessionWhenTheStoreStillHoldsIt", () =>
    world({ github: () => ok({ error: "bad_refresh_token", error_description: "x" }) }).run(
      Effect.gen(function* () {
        yield* due();
        expect((yield* Effect.flip(caller))._tag).toBe("AuthRefused");
        expect(Option.isNone(yield* stored("tok"))).toBe(true);
      }),
    ),
  );

  it.effect("keepsTheSessionWhenAnotherHolderReplacedTheToken", () => {
    // Another isolate refreshed first: by the time GitHub refuses this check's refresh token,
    // the store holds the winner's token. That session is live; it is answered, not deleted.
    let other: Effect.Effect<void> = Effect.void;
    const w = world({
      before: (_, url) => (url.endsWith("/login/oauth/access_token") ? other : Effect.void),
      github: () => ok({ error: "bad_refresh_token", error_description: "x" }),
    });
    return w.run(
      Effect.gen(function* () {
        yield* due();
        const vault = yield* Vault;
        const sessions = yield* Sessions;
        const h = yield* hash("tok");
        const s = Option.getOrThrow(yield* sessions.session(h, T0));
        const winner: Session = {
          ...s,
          checkedAt: T0,
          github: Option.some(
            yield* vault.seal(
              `session/${h}`,
              Schema.encodeSync(Schema.fromJsonString(User.UserToken))(
                userToken("ghu_winner", T0_SECS + 8 * 3600, "ghr_winner"),
              ),
            ),
          ),
        };
        other = Effect.orDie(sessions.update(h, winner));
        const c = yield* caller;
        expect(Redacted.value(yield* c.githubToken)).toBe("ghu_winner");
        expect(yield* storedAccess).toBe("ghu_winner");
      }),
    );
  });
});

describe("a refused token's delete", () => {
  it.effect("losesNoSessionAWinnerWroteJustBeforeIt", () => {
    // GitHub refuses this check's refresh token; between that and the delete, the winner writes
    // its fresh token. The delete's condition is in its statement: the winner's session stands.
    let winner: Effect.Effect<void> = Effect.void;
    const w = world({
      github: () => ok({ error: "bad_refresh_token", error_description: "x" }),
      sessions: (s) => ({
        ...s,
        delete: (h) => Effect.andThen(winner, s.delete(h)),
        deleteIfSealed: (h, sealed) => Effect.andThen(winner, s.deleteIfSealed(h, sealed)),
      }),
    });
    return w.run(
      Effect.gen(function* () {
        yield* due();
        const vault = yield* Vault;
        const sessions = yield* Sessions;
        const h = yield* hash("tok");
        const s = Option.getOrThrow(yield* sessions.session(h, T0));
        const fresh: Session = {
          ...s,
          checkedAt: T0,
          github: Option.some(
            yield* vault.seal(
              `session/${h}`,
              Schema.encodeSync(Schema.fromJsonString(User.UserToken))(
                userToken("ghu_winner", T0_SECS + 8 * 3600, "ghr_winner"),
              ),
            ),
          ),
        };
        winner = Effect.orDie(sessions.update(h, fresh));
        yield* Effect.result(caller);
        expect(yield* storedAccess).toBe("ghu_winner");
      }),
    );
  });

  it.effect("thatStallsEndsWithinTheBudgetAndDeletesNothingLate", () => {
    const held = storeGate();
    const w = world({
      github: () => ok({ error: "bad_refresh_token", error_description: "x" }),
      sessions: (s) => ({
        ...s,
        delete: (h) => Effect.andThen(held.hold, s.delete(h)),
        deleteIfSealed: (h, sealed) => Effect.andThen(held.hold, s.deleteIfSealed(h, sealed)),
      }),
    });
    return w.run(
      Effect.gen(function* () {
        yield* due();
        const first = yield* Effect.forkChild(Effect.result(caller));
        yield* held.begun;
        yield* TestClock.adjust(5_000);
        // Joined with the clock standing still: it ends only because the budget ended it.
        yield* Fiber.join(first);
        yield* held.release;
        expect(Option.isSome(yield* stored("tok", T0))).toBe(true);
      }),
    );
  });
});

describe("a refused token, after this check's own refresh", () => {
  it.effect("deletesTheSessionWhenTheStoreHoldsTheTokenThisCheckSaved", () =>
    // This check refreshed and saved; GitHub then refuses the new token. The store holds the
    // very seal this check wrote: nobody else's, so the session ends.
    world({
      github: (call: Call) =>
        isRefresh(call.method, call.url)
          ? ok({ access_token: "ghu_new", expires_in: 28800, refresh_token: "ghr_new" })
          : [401, "", "{}"],
    }).run(
      Effect.gen(function* () {
        yield* due();
        expect((yield* Effect.flip(caller))._tag).toBe("AuthRefused");
        expect(Option.isNone(yield* stored("tok"))).toBe(true);
      }),
    ),
  );
});

describe("the hold", () => {
  it.effect("countsFromTheClaimsClockNotTheRequestsStart", () => {
    // The request read the session, then waited; its claim, later, holds from its own instant.
    const held = storeGate();
    let reads = 0;
    const claims: Array<readonly [number, number]> = [];
    const w = world({
      github: () => ok({ installations: [] }),
      sessions: (s) => ({
        ...s,
        session: (tokenHash, now) =>
          Effect.suspend(() => {
            reads++;
            return reads === 1
              ? Effect.andThen(held.hold, s.session(tokenHash, now))
              : s.session(tokenHash, now);
          }),
        claimCheck: (tokenHash, now, until) =>
          Effect.suspend(() => {
            claims.push([now, until]);
            return s.claimCheck(tokenHash, now, until);
          }),
      }),
    });
    return w.run(
      Effect.gen(function* () {
        yield* session("tok", {
          checkedAt: T0 - RECHECK,
          github: userToken("ghu_x", T0_SECS + 8 * 3600),
        });
        const first = yield* Effect.forkChild(caller);
        yield* held.begun;
        yield* TestClock.adjust(30_000);
        yield* held.release;
        yield* Fiber.join(first);
        expect(claims).toEqual([[T0 + 30_000, T0 + 30_000 + CHECK_HOLD]]);
      }),
    );
  });
});

describe("the check's outcome", () => {
  it.effect("afterARefreshAFailedReadAnswersWithTheFreshToken", () =>
    // The Rust answers with the session as it was before the refresh, whose token GitHub has
    // just retired; the store already holds the new one.
    world({
      github: (call: Call) =>
        isRefresh(call.method, call.url)
          ? ok({ access_token: "ghu_new", expires_in: 28800, refresh_token: "ghr_new" })
          : [502, "", "bad gateway"],
    }).run(
      Effect.gen(function* () {
        yield* due();
        const c = yield* caller;
        expect(Redacted.value(yield* c.githubToken)).toBe("ghu_new");
      }),
    ),
  );

  it.effect("aRefreshAnsweredLateInTheBudgetIsStillSaved", () => {
    // GitHub answers just before the refresh call's own timeout: the save still has its bound.
    const held = gate(isRefresh);
    const w = world({
      before: held.before,
      github: (call: Call) =>
        isRefresh(call.method, call.url)
          ? ok({ access_token: "ghu_new", expires_in: 28800, refresh_token: "ghr_new" })
          : ok({ installations: [] }),
    });
    return w.run(
      Effect.gen(function* () {
        yield* due();
        const first = yield* Effect.forkChild(caller);
        yield* held.begun;
        yield* TestClock.adjust(REFRESH_BOUND - 1);
        yield* held.release;
        yield* Fiber.join(first);
        expect(yield* storedAccess).toBe("ghu_new");
      }),
    );
  });

  it.effect("aCheckAnotherRequestFinishedMeanwhileIsNotRunAgain", () => {
    // This request read the session while it was due; another finished its check, and its hold
    // ran out, before this one claimed. The claim succeeds: the session it reads again is fresh.
    let stale: Option.Option<Session> = Option.none();
    const w = world({
      github: () => [500, "", "{}"],
      sessions: (s) => ({
        ...s,
        session: (tokenHash, now) =>
          Effect.suspend(() =>
            Option.match(stale, {
              onNone: () => s.session(tokenHash, now),
              onSome: (snapshot) => {
                stale = Option.none();
                return Effect.succeed(Option.some(snapshot));
              },
            }),
          ),
      }),
    });
    return w.run(
      Effect.gen(function* () {
        yield* session("tok", { github: userToken("ghu_x", T0_SECS + 8 * 3600) });
        const sessions = yield* Sessions;
        const fresh = Option.getOrThrow(yield* sessions.session(yield* hash("tok"), T0));
        stale = Option.some({ ...fresh, checkedAt: T0 - RECHECK });
        expect((yield* caller)._tag).toBe("User");
        expect(w.calls.length).toBe(0);
      }),
    );
  });
});
