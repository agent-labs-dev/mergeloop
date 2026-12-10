// What a permission cache must do, as a model written from the specification alone, with no
// knowledge of how the cache keeps time: a list of what was put, with which value, at which true
// time.
//
// A hit must return the value last put for that key, put less than `SEEN_FOR` ago in true
// elapsed time, with no step back of the clock since. A miss is allowed only when that entry
// expired, was pushed out by the cap in oldest-first order, or the clock stepped back since it was
// put. Every step of the clock is followed by a get, so a cache is shown each step back: one it
// is never shown it cannot know of.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { SEEN_FOR } from "../../src/constants.ts";
import type { Recent } from "../../src/Seen.ts";

/** A seeded generator: mulberry32. */
export const prng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

interface Put {
  readonly key: string;
  readonly value: number;
  /** True time, which never goes back. */
  readonly at: number;
}

/**
 * Drives `make(cap)` through random puts, gets and clock steps from `seed`, and checks each get
 * against the model: the first violation found, or `undefined`.
 */
export const checkRecent = (
  make: (cap: number) => Recent<number>,
  seed: number,
  steps = 3000,
): Effect.Effect<string | undefined> =>
  Effect.gen(function* () {
    const rand = prng(seed);
    const CAP = 6;
    const KEYS = 10;
    const start = 1_800_000_000_000;
    let clock = start;
    let trueTime = 0;
    yield* TestClock.setTime(clock);
    const cache = make(CAP);
    // What the cache holds, by the specification: oldest put first.
    let held: Array<Put> = [];
    let next = 0;
    const expire = () => {
      held = held.filter((p) => trueTime - p.at < SEEN_FOR);
    };
    const get = (key: string, step: number) =>
      Effect.gen(function* () {
        expire();
        const got = yield* cache.get(key);
        const want = held.find((p) => p.key === key);
        if (Option.isSome(got)) {
          if (want === undefined) return `step ${step}: a hit for ${key}, which must have gone`;
          if (got.value !== want.value) {
            return `step ${step}: ${key} gave ${got.value}, last put ${want.value}`;
          }
        } else if (want !== undefined) {
          return `step ${step}: a miss for ${key}, put ${trueTime - want.at} ms ago and live`;
        }
        return undefined;
      });
    for (let step = 0; step < steps; step++) {
      const roll = rand();
      const key = `k${Math.floor(rand() * KEYS)}`;
      if (roll < 0.45) {
        const value = next++;
        yield* cache.put(key, value);
        expire();
        held = held.filter((p) => p.key !== key);
        if (held.length >= CAP) held = held.slice(1);
        held.push({ key, value, at: trueTime });
      } else if (roll < 0.8) {
        const v = yield* get(key, step);
        if (v !== undefined) return v;
      } else {
        // The clock steps, mostly forward, sometimes back; true time only goes forward.
        if (rand() < 0.8) {
          // Whole minutes half the time, so a get lands on the instant an entry expires.
          const by = rand() < 0.5 ? Math.floor(rand() * 5) * 60_000 : Math.floor(rand() * 120_000);
          clock += by;
          trueTime += by;
        } else {
          clock -= 1 + Math.floor(rand() * 600_000);
          // Everything put before a step back may be forgotten, and none of it may be a hit.
          held = [];
        }
        yield* TestClock.setTime(clock);
        const v = yield* get(`k${Math.floor(rand() * KEYS)}`, step);
        if (v !== undefined) return v;
      }
    }
    return undefined;
  });
