// Caches each broken one way, for the specification's model to catch: the review's five, and
// three more. Each is the real `recent` with one thing wrong.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { SEEN_FOR } from "../../src/constants.ts";
import type { Recent } from "../../src/Seen.ts";

interface Breaks {
  readonly getMisses?: boolean;
  readonly wrongValue?: boolean;
  readonly evictNewest?: boolean;
  readonly clearAtCap?: boolean;
  readonly rePutStays?: boolean;
  readonly clampNotClear?: boolean;
  readonly liveOneMore?: boolean;
  readonly hitRefreshes?: boolean;
}

const broken =
  (b: Breaks) =>
  (cap: number): Recent<number> => {
    const map = new Map<string, { at: number; value: number }>();
    let last = Number.NEGATIVE_INFINITY;
    const observe = (now: number) => {
      if (now < last && !b.clampNotClear) map.clear();
      last = b.clampNotClear ? Math.max(last, now) : now;
      return b.clampNotClear ? last : now;
    };
    const live = (at: number, now: number) =>
      (b.liveOneMore ? now - at <= SEEN_FOR : now - at < SEEN_FOR) && now >= at;
    return {
      cap,
      get: (key) =>
        Effect.map(Clock.currentTimeMillis, (clock) => {
          const now = observe(clock);
          const e = map.get(key);
          if (b.getMisses || e === undefined || !live(e.at, now)) return Option.none();
          if (b.hitRefreshes) {
            map.delete(key);
            map.set(key, { at: now, value: e.value });
          }
          return Option.some(e.value);
        }),
      put: (key, value) =>
        Effect.map(Clock.currentTimeMillis, (clock) => {
          const now = observe(clock);
          for (const [k, e] of map) {
            if (now - e.at < SEEN_FOR) break;
            map.delete(k);
          }
          if (!b.rePutStays) map.delete(key);
          if (map.size >= cap && !map.has(key)) {
            if (b.clearAtCap) map.clear();
            else {
              const keys = [...map.keys()];
              const out = b.evictNewest ? keys[keys.length - 1] : keys[0];
              if (out !== undefined) map.delete(out);
            }
          }
          const prior = map.get(key);
          if (prior !== undefined && b.rePutStays) {
            prior.at = now;
            prior.value = b.wrongValue ? -1 : value;
          } else map.set(key, { at: now, value: b.wrongValue ? -1 : value });
        }),
      size: () => map.size,
      entries: () => Array.from(map, ([key, e]) => ({ key, at: e.at })),
    };
  };

export const BREAKS: ReadonlyArray<readonly [string, (cap: number) => Recent<number>]> = [
  ["P1 a get that always misses", broken({ getMisses: true })],
  ["P2 a put that keeps the wrong value", broken({ wrongValue: true })],
  ["P3 evicting the newest at the cap", broken({ evictNewest: true })],
  ["P4 clearing the whole map at the cap", broken({ clearAtCap: true })],
  ["P5 a re-put that keeps its place", broken({ rePutStays: true })],
  ["P6 a stamp clamped to the last, as round 3 did, not a clear", broken({ clampNotClear: true })],
  ["P7 an entry live one instant past SEEN_FOR", broken({ liveOneMore: true })],
  ["P8 a hit that extends a life", broken({ hitRefreshes: true })],
];

/** The same cache with nothing broken: the model must pass it, or its catches mean nothing. */
export const unbroken = broken({});
