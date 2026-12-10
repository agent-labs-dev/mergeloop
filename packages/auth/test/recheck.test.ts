// The hourly check as sequences in time, on the test clock: one refresh per session, by
// construction. A holder gives up before its hold ends, so no second request can claim the check
// while the first is still spending the single-use refresh token. A fiber is joined with the test
// clock standing still: had it not ended by then, the join would never return.
import { describe, expect, it } from "@effect/vitest";
import { Vault } from "@mergeloop/vault";
import { type Session, Sessions } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { Auth } from "../src/Auth.ts";
import { CHECK_DEADLINE, CHECK_HOLD, RECHECK } from "../src/constants.ts";
import { hash } from "../src/crypto.ts";
import {
  type Call,
  type Scripted,
  session,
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

/**
 * Moves the test clock `ms` forward a second at a time, letting other fibers run between steps:
 * a fiber that set its timer a step late still sees the time pass, a second late at most.
 */
const advance = (ms: number) =>
  Effect.gen(function* () {
    for (let left = ms; left > 0; left -= 1000) {
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      yield* TestClock.adjust(Math.min(1000, left));
    }
    for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
  });

const caller = Effect.flatMap(Auth, (a) => a.caller(withCookies("mp_session=tok")));

describe("the check's deadline", () => {
  it("isHalfTheHold", () => {
    expect(CHECK_DEADLINE * 2).toBe(CHECK_HOLD);
  });

  it.effect("aSlowRefreshNeverOutlivesItsHold", () => {
    let refreshes = 0;
    return world({
      // GitHub takes longer to refresh than the hold lasts.
      delayMs: (_, url) => (url.endsWith("/login/oauth/access_token") ? CHECK_HOLD + 10_000 : 0),
      github: (call: Call) => {
        if (call.path === "/login/oauth/access_token") {
          refreshes++;
          return ok({
            access_token: `ghu_new${refreshes}`,
            expires_in: 28800,
            refresh_token: `ghr_${refreshes}`,
          });
        }
        return ok({ installations: [] });
      },
    }).run(
      Effect.gen(function* () {
        yield* due();
        const first = yield* Effect.forkChild(caller);
        // Before the hold ends, its holder has given up: it answers with the session it has.
        yield* advance(CHECK_HOLD - 1000);
        // Joined with the clock standing still: it ends only if it gave up by itself.
        expect((yield* Fiber.join(first))._tag).toBe("User");
        // The next request, after the hold, claims the check again: the first is long gone.
        yield* advance(1000);
        const second = yield* Effect.forkChild(caller);
        yield* advance(CHECK_HOLD);
        yield* Fiber.join(second);
        // No refresh GitHub answered was spent twice: the first never came back.
        expect(refreshes).toBe(0);
      }),
    );
  });

  it.effect("aSlowReadOfManyPagesIsBoundedByTheDeadlineToo", () => {
    let pages = 0;
    return world({
      delayMs: (_, url) => (url.includes("/user/installations") ? 20_000 : 0),
      github: () => {
        pages++;
        return ok({
          installations: Array.from({ length: 100 }, (_, i) => ({
            id: i + 1,
            account: { login: `a${i}` },
          })),
        });
      },
    }).run(
      Effect.gen(function* () {
        yield* session("tok", {
          checkedAt: T0 - RECHECK,
          github: userToken("ghu_x", T0_SECS + 8 * 3600),
        });
        const first = yield* Effect.forkChild(caller);
        yield* advance(CHECK_DEADLINE + 1000);
        // Joined with the clock standing still: it ends only if the deadline ended it.
        expect((yield* Fiber.join(first))._tag).toBe("User");
        expect(pages).toBeLessThanOrEqual(2);
      }),
    );
  });

  it.effect("afterARefreshAFailedReadAnswersWithTheFreshToken", () =>
    // The Rust answers with the session as it was before the refresh, whose token GitHub has
    // just retired; the store already holds the new one.
    world({
      github: (call: Call) =>
        call.path === "/login/oauth/access_token"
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

  it.effect("aCheckAnotherRequestFinishedMeanwhileIsNotRunAgain", () => {
    // This request read the session while it was due; another finished its check, and its hold
    // ran out, before this one claimed. The claim succeeds: the session it reads again is fresh.
    let stale: Option.Option<Session> = Option.none();
    const w = world({
      github: () => [500, "", "{}"],
      sessions: (s) => ({
        ...s,
        session: (tokenHash, now) =>
          Option.match(stale, {
            onNone: () => s.session(tokenHash, now),
            onSome: (snapshot) => {
              stale = Option.none();
              return Effect.succeed(Option.some(snapshot));
            },
          }),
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

  it.effect("aRefreshGitHubAnsweredIsSavedEvenAsTheDeadlineFalls", () => {
    // GitHub answers the refresh just before the deadline, and the save takes past it: the old
    // refresh token is spent, so the new one must land, or the session is lost at its next check.
    let saves = 0;
    const w = world({
      delayMs: (_, url) => (url.endsWith("/login/oauth/access_token") ? CHECK_DEADLINE - 1000 : 0),
      github: (call: Call) =>
        call.path === "/login/oauth/access_token"
          ? ok({ access_token: "ghu_new", expires_in: 28800, refresh_token: "ghr_new" })
          : ok({ installations: [] }),
      sessions: (s) => ({
        ...s,
        update: (tokenHash, next) => {
          saves++;
          return Effect.andThen(Effect.sleep(saves === 1 ? 5000 : 0), s.update(tokenHash, next));
        },
      }),
    });
    return w.run(
      Effect.gen(function* () {
        yield* due();
        const first = yield* Effect.forkChild(caller);
        yield* advance(CHECK_DEADLINE + 10_000);
        yield* Fiber.join(first);
        const stored = Option.getOrThrow(
          yield* Effect.flatMap(Sessions, (s) =>
            Effect.flatMap(hash("tok"), (h) => s.session(h, T0)),
          ),
        );
        const vault = yield* Vault;
        const opened = yield* vault.open(
          `session/${yield* hash("tok")}`,
          Option.getOrThrow(stored.github),
        );
        expect(Redacted.value(opened.value)).toContain("ghu_new");
      }),
    );
  });
});
