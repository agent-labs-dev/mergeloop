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
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { Auth } from "../src/Auth.ts";
import { CHECK_DEADLINE, CHECK_HOLD, RECHECK, SAVE_BOUND } from "../src/constants.ts";
import { hash } from "../src/crypto.ts";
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
        // The refresh is given up `SAVE_BOUND` before the budget ends.
        yield* TestClock.adjust(CHECK_DEADLINE - SAVE_BOUND);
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
        yield* TestClock.adjust(CHECK_DEADLINE);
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
        yield* TestClock.adjust(CHECK_DEADLINE);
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
    // last write is at most `CHECK_DEADLINE` after its claim; an isolate whose clock runs 44 s
    // ahead, asking just before then, is refused.
    world().run(
      Effect.gen(function* () {
        yield* due();
        const sessions = yield* Sessions;
        const h = yield* hash("tok");
        expect(yield* sessions.claimCheck(h, T0, T0 + CHECK_HOLD)).toBe(true);
        const skew = 44_000;
        expect(
          yield* sessions.claimCheck(
            h,
            T0 + CHECK_DEADLINE - 1 + skew,
            T0 + CHECK_DEADLINE + skew + CHECK_HOLD,
          ),
        ).toBe(false);
        // Past three budgets of skew, the hold can no longer promise it.
        expect(CHECK_HOLD - CHECK_DEADLINE).toBe(45_000);
      }),
    ),
  );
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
    // GitHub answers just before the refresh's own bound: the save still has `SAVE_BOUND`.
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
        yield* TestClock.adjust(CHECK_DEADLINE - SAVE_BOUND - 1);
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
