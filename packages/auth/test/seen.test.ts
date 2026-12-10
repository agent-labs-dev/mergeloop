// The permission cache's invariants. The cache stamps its own entries, never below the last
// stamp it gave, so the order entries go in is the order of their stamps: the expired are always
// a prefix, and the front sweep removes exactly them. A hit writes nothing, so an entry's life
// runs from when GitHub last said so. Not in the Rust, whose `Recent` takes `Instant::now()` at
// put but whose callers re-put on a hit.
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Auth } from "../src/Auth.ts";
import { SEEN_FOR } from "../src/constants.ts";
import { recent, Seen } from "../src/Seen.ts";
import { bearer, type Call, gate, type Scripted, T0, world } from "./support.ts";

const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];
const repo = (s: string) => Option.getOrThrow(RepoName.parse(s));

describe("the cache, as sequences", () => {
  it.effect("aSlowRequestNeverWipesWhatOthersLearnedMeanwhile", () => {
    // A request asks GitHub about o/slow and waits; meanwhile another learns o/fast. When the
    // first comes back, o/fast is still known: no second call for it.
    const held = gate((_, url) => url.endsWith("/repos/o/slow"));
    const github = (call: Call): Scripted => {
      if (call.path === "/rate_limit") return ok({});
      if (call.path === "/repos/o/slow" || call.path === "/repos/o/fast") return ok({});
      if (call.path.endsWith("/installation")) return ok({ id: 1 });
      return [404, "", "{}"];
    };
    const w = world({ github, before: held.before });
    return w.run(
      Effect.gen(function* () {
        const c = yield* Effect.flatMap(Auth, (a) => a.caller(bearer("ghp_t")));
        const slow = yield* Effect.forkChild(c.workspaceOf(repo("o/slow")));
        yield* held.begun;
        yield* TestClock.adjust(100);
        expect(yield* c.workspaceOf(repo("o/fast"))).toBe(1);
        yield* held.release;
        expect(yield* Fiber.join(slow)).toBe(1);
        expect(yield* c.workspaceOf(repo("o/fast"))).toBe(1);
        expect(w.calls.filter((x) => x.path === "/repos/o/fast").length).toBe(1);
        expect(w.calls.filter((x) => x.path === "/repos/o/fast/installation").length).toBe(1);
      }),
    );
  });

  it.effect("aDemotedAdminLosesAdminWithinFiveMinutesHoweverOftenTheyAsk", () => {
    // The Rust re-puts on every hit: a user asking every four minutes kept admin for ever.
    let admin = true;
    const w = world({
      github: (call: Call) => {
        if (call.path === "/rate_limit") return ok({});
        if (call.path === "/repos/o/r") return ok({ permissions: { push: true, admin } });
        if (call.path === "/repos/o/r/installation") return ok({ id: 1 });
        return [404, "", "{}"];
      },
    });
    return w.run(
      Effect.gen(function* () {
        const c = yield* Effect.flatMap(Auth, (a) => a.caller(bearer("ghp_x")));
        expect(yield* c.repoAdmin(1, repo("o/r"))).toBe(1);
        admin = false;
        yield* TestClock.adjust(4 * 60_000);
        expect(yield* c.repoAdmin(1, repo("o/r"))).toBe(1);
        yield* TestClock.adjust(60_000);
        const refused = yield* Effect.flip(c.repoAdmin(1, repo("o/r")));
        expect(refused._tag === "AuthRefused" && refused.status).toBe(403);
      }),
    );
  });
});

/** A seeded generator: mulberry32. */
const prng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

describe("the cache, as a property", () => {
  for (const seed of [1, 2, 3, 42, 1337, 2026, 31337, 65537]) {
    it.effect(`noExpiredHitNoWrongEvictionNoWritingGet seed ${seed}`, () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);
        const rand = prng(seed);
        const CAP = 6;
        const r = recent<number>(CAP);
        // The model: each key's stamp, as the cache must give it.
        const stamps = new Map<string, number>();
        let last = Number.NEGATIVE_INFINITY;
        let clock = T0;
        // Returned only while young: within `SEEN_FOR` of its stamp, and not stamped after now.
        const live = (at: number) => clock - at < SEEN_FOR && clock >= at;
        // Expired: `SEEN_FOR` past its stamp. One stamped after a clock that went back is not.
        const expired = (at: number) => clock - at >= SEEN_FOR;
        for (let step = 0; step < 2000; step++) {
          const roll = rand();
          const key = `k${Math.floor(rand() * 10)}`;
          if (roll < 0.45) {
            const before = r.entries();
            const presentLive = before.filter((e) => !expired(e.at)).map((e) => e.key);
            const anyExpired = before.some((e) => expired(e.at));
            yield* r.put(key, step);
            const stamp = Math.max(clock, last);
            last = stamp;
            stamps.set(key, stamp);
            const after = r.entries();
            const kept = new Set(after.map((e) => e.key));
            expect(after.find((e) => e.key === key)?.at).toBe(stamp);
            expect(after.length).toBeLessThanOrEqual(CAP);
            for (const k of presentLive) {
              if (kept.has(k) || k === key) continue;
              // A live entry went: only at the cap, and with no expired one left to go first.
              expect(before.length).toBe(CAP);
              expect(anyExpired).toBe(false);
            }
            // Order is the order of stamps.
            for (let i = 1; i < after.length; i++) {
              expect((after[i]?.at ?? 0) >= (after[i - 1]?.at ?? 0)).toBe(true);
            }
          } else if (roll < 0.8) {
            const before = JSON.stringify(r.entries());
            const got = yield* r.get(key);
            expect(JSON.stringify(r.entries())).toBe(before);
            if (Option.isSome(got)) {
              const at = stamps.get(key);
              expect(at !== undefined && live(at)).toBe(true);
            }
          } else {
            // The clock steps, mostly forward, sometimes back.
            const by = rand() < 0.8 ? Math.floor(rand() * 200_000) : -Math.floor(rand() * 90_000);
            clock += by;
            yield* TestClock.setTime(clock);
          }
        }
      }),
    );
  }

  it.effect("everyMapOfSeenIsARecent", () =>
    Effect.gen(function* () {
      const seen = yield* Seen;
      for (const m of [
        seen.tokens,
        seen.reads,
        seen.repos,
        seen.installations,
        seen.admins,
        seen.writers,
      ]) {
        expect(typeof m.entries).toBe("function");
        expect(m.cap).toBeGreaterThan(0);
      }
    }).pipe(Effect.provide(Seen.layerMemory)),
  );
});
