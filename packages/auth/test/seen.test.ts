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
import { recent, SEEN_CAP, Seen } from "../src/Seen.ts";
import { BREAKS, unbroken } from "./fixtures/brokenRecent.ts";
import { checkRecent } from "./fixtures/recentSpec.ts";
import { asRepo, bearer, type Call, gate, type Scripted, T0, world } from "./support.ts";

const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];
const repo = (s: string) => Option.getOrThrow(RepoName.parse(s));

describe("the cache, as sequences", () => {
  it.effect("aSlowRequestNeverWipesWhatOthersLearnedMeanwhile", () => {
    // A request asks GitHub about o/slow and waits; meanwhile another learns o/fast. When the
    // first comes back, o/fast is still known: no second call for it.
    const held = gate((_, url) => url.endsWith("/repos/o/slow"));
    const github = (call: Call): Scripted => {
      if (call.path === "/rate_limit") return ok({});
      if (call.path === "/repos/o/slow" || call.path === "/repos/o/fast")
        return ok(asRepo(call.path));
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
        if (call.path === "/repos/o/r")
          return ok({ ...asRepo(call.path), permissions: { push: true, admin } });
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

const SEEDS = [1, 2, 3, 42, 1337, 2026, 31337, 65537];

describe("the cache, as a property", () => {
  for (const seed of SEEDS) {
    it.effect(`theCacheMeetsItsSpecification seed ${seed}`, () =>
      Effect.map(
        checkRecent((cap) => recent<number>(cap), seed),
        (v) => expect(v).toBeUndefined(),
      ),
    );
  }

  it.effect("theModelPassesTheSameCacheWithNothingBroken", () =>
    Effect.gen(function* () {
      for (const seed of SEEDS) expect(yield* checkRecent(unbroken, seed)).toBeUndefined();
    }),
  );

  for (const [what, make] of BREAKS) {
    it.effect(`theModelCatches ${what}`, () =>
      Effect.gen(function* () {
        const found: Array<string> = [];
        for (const seed of SEEDS) {
          const v = yield* checkRecent(make, seed);
          if (v !== undefined) found.push(v);
        }
        expect(found.length, what).toBeGreaterThan(0);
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
        expect(m.cap).toBe(SEEN_CAP);
      }
    }).pipe(Effect.provide(Seen.layerMemory)),
  );
});

describe("the cache, when the clock goes back", () => {
  it.effect("forgetsWhatItKnewAndStampsFromTheNewTime", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const r = recent<number>();
      yield* r.put("a", 1);
      yield* TestClock.setTime(T0 - 10 * 60_000);
      // A step back: nothing known before it is a hit, and what is put now lives from now.
      expect(yield* r.get("a")).toEqual(Option.none());
      yield* r.put("b", 2);
      expect(yield* r.get("b")).toEqual(Option.some(2));
      expect(r.entries()).toEqual([{ key: "b", at: T0 - 10 * 60_000 }]);
    }),
  );

  it.effect("aDemotedAdminNeverRegainsAdminAfterTheClockStepsBack", () => {
    // The review's sequence: a yes learned at T0, the clock steps back ten minutes, a yes learned
    // then, GitHub says no a second later. When the clock reaches T0 again, ten minutes after the
    // demotion, the yes must not come alive: GitHub is asked, and says no.
    let admin = true;
    const w = world({
      github: (call: Call) => {
        if (call.path === "/rate_limit") return ok({});
        if (call.path === "/repos/o/r")
          return ok({ ...asRepo(call.path), permissions: { push: true, admin } });
        if (call.path === "/repos/o/other")
          return ok({ ...asRepo(call.path), permissions: { push: true, admin: true } });
        if (call.path.endsWith("/installation")) return ok({ id: 1 });
        return [404, "", "{}"];
      },
    });
    return w.run(
      Effect.gen(function* () {
        const c = yield* Effect.flatMap(Auth, (a) => a.caller(bearer("ghp_alice")));
        expect(yield* c.repoAdmin(1, repo("o/other"))).toBe(1);
        const STEP_BACK = 10 * 60_000;
        yield* TestClock.setTime(T0 - STEP_BACK);
        expect(yield* c.repoAdmin(1, repo("o/r"))).toBe(1);
        admin = false;
        yield* TestClock.adjust(1_000);
        yield* TestClock.adjust(STEP_BACK - 1_000);
        for (const after of [0, SEEN_FOR - 1]) {
          yield* TestClock.adjust(after);
          const e = yield* Effect.flip(c.repoAdmin(1, repo("o/r")));
          expect(e._tag === "AuthRefused" && e.status).toBe(403);
        }
      }),
    );
  });
});

describe("a put", () => {
  it.effect("visitsOnlyTheExpiredAtTheFrontAndTheFirstLiveOne", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const probe = { visited: 0 };
      const r = recent<number>(SEEN_CAP, probe);
      for (let i = 0; i < 1000; i++) yield* r.put(`k${i}`, i);
      probe.visited = 0;
      yield* r.put("one more", 0);
      expect(probe.visited).toBe(1);
      // Two expired at the front, then a live one: three visited, two gone.
      yield* TestClock.setTime(T0 + SEEN_FOR);
      const s = recent<number>(SEEN_CAP, probe);
      yield* TestClock.setTime(T0);
      yield* s.put("a", 0);
      yield* s.put("b", 0);
      yield* TestClock.setTime(T0 + 1000);
      yield* s.put("c", 0);
      yield* TestClock.setTime(T0 + SEEN_FOR + 500);
      probe.visited = 0;
      yield* s.put("d", 0);
      expect(probe.visited).toBe(3);
      expect(s.entries().map((e) => e.key)).toEqual(["c", "d"]);
    }),
  );
});
