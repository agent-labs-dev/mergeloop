// One clock contract, both clocks (review 8, J8a): what a wait of each boundary length is (`timer`),
// and what `after`, `sleep` and `every` do with it, on the platform's clock and on the tests'.
import { afterEach, describe, expect, it, vi } from "vitest";
// The handler's `after`, named apart from vitest's hook of that name.
import {
  after as abortsAfter,
  type Clock,
  MAX_TIMER_MS,
  REAL_CLOCK,
  type Timer,
  timer,
} from "../src/handler.ts";
import { T0, TestClock } from "./clock.ts";

/** Each boundary length, and what the contract says it is. */
const TABLE: ReadonlyArray<readonly [number, Timer]> = [
  [-1, { kind: "past" }],
  [0, { kind: "past" }],
  [-0, { kind: "past" }],
  [0.5, { kind: "in", ms: 1 }],
  [1, { kind: "in", ms: 1 }],
  [Number.NaN, { kind: "past" }],
  [Number.POSITIVE_INFINITY, { kind: "never" }],
  [Number.NEGATIVE_INFINITY, { kind: "past" }],
  [2 ** 31 - 1, { kind: "in", ms: MAX_TIMER_MS }],
  [2 ** 31, { kind: "in", ms: MAX_TIMER_MS }],
  [1e15, { kind: "in", ms: MAX_TIMER_MS }],
];

const SMALL = new Set([0.5, 1]);
const real = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/**
 * The delays `REAL_CLOCK` asks the platform's `setTimeout` and `setInterval` for, for a fraction
 * and two lengths past the longest timer, neither timer run.
 */
const platformDelays = () => {
  const timeouts: Array<number> = [];
  const intervals: Array<number> = [];
  const timeout = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    _fn: unknown,
    ms?: number,
  ) => {
    timeouts.push(ms as number);
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout);
  const interval = vi.spyOn(globalThis, "setInterval").mockImplementation(((
    _fn: unknown,
    ms?: number,
  ) => {
    intervals.push(ms as number);
    return 0 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval);
  const ac = new AbortController();
  for (const ms of [0.5, 2 ** 31, 1e15]) {
    void REAL_CLOCK.sleep(ms, ac.signal);
    REAL_CLOCK.every(ms, () => {}, ac.signal);
  }
  ac.abort();
  timeout.mockRestore();
  interval.mockRestore();
  return { timeouts, intervals };
};

describe("one clock contract, both clocks (review 8, J8a)", () => {
  it("says what each boundary length is", () => {
    for (const [ms, t] of TABLE) expect([ms, timer(ms)]).toEqual([ms, t]);
    expect(MAX_TIMER_MS).toBe(2_147_483_647);
  });

  it("the platform's `after`: aborted at once, synchronously, exactly when past; else after its timer", async () => {
    const timeouts: Array<number> = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      timeouts.push(ms);
      return timeout(ms);
    });
    const signals = TABLE.map(([ms, t]) => {
      expect(() => REAL_CLOCK.after(ms)).not.toThrow();
      expect(() => abortsAfter(REAL_CLOCK, ms)).not.toThrow();
      const s = REAL_CLOCK.after(ms);
      expect([ms, s.aborted, abortsAfter(REAL_CLOCK, ms).aborted]).toEqual([
        ms,
        t.kind === "past",
        t.kind === "past",
      ]);
      return [ms, t, s] as const;
    });
    // Each timer the platform is asked for is the contract's length: whole, and never past the most.
    expect(timeouts).toEqual(
      TABLE.flatMap(([, t]) => (t.kind === "in" ? [t.ms, t.ms, t.ms, t.ms] : [])),
    );
    await real(20);
    for (const [ms, t, s] of signals)
      expect([ms, s.aborted]).toEqual([ms, t.kind === "past" || SMALL.has(ms)]);
  });

  it("the tests' `after`: the same, by the same contract", () => {
    const clock = new TestClock(false);
    const signals = TABLE.map(([ms, t]) => {
      const s = clock.after(ms);
      expect([ms, s.aborted, abortsAfter(clock, ms).aborted]).toEqual([
        ms,
        t.kind === "past",
        t.kind === "past",
      ]);
      return [ms, t, s] as const;
    });
    clock.advance(1);
    for (const [ms, t, s] of signals)
      expect([ms, s.aborted]).toEqual([ms, t.kind === "past" || SMALL.has(ms)]);
    clock.advance(MAX_TIMER_MS - 2);
    for (const [ms, t, s] of signals)
      expect([ms, s.aborted]).toEqual([ms, t.kind === "past" || SMALL.has(ms)]);
    clock.advance(1);
    for (const [ms, t, s] of signals) expect([ms, s.aborted]).toEqual([ms, t.kind !== "never"]);
  });

  const sleeps = async (clock: Clock, wait: () => Promise<void>, far?: () => Promise<void>) => {
    const going = new AbortController();
    // By place in the table, not by length: a map would take 0 and -0 for one key.
    const woke = TABLE.map(() => false);
    TABLE.forEach(([ms], i) => {
      void clock.sleep(ms, going.signal).then(() => {
        woke[i] = true;
      });
    });
    await turns(3);
    expect(woke).toEqual(TABLE.map(([, t]) => t.kind === "past"));
    await wait();
    expect(woke).toEqual(TABLE.map(([ms, t]) => t.kind === "past" || SMALL.has(ms)));
    // The longest: each beyond it waits only that long; never, until its signal.
    if (far !== undefined) {
      await far();
      expect(woke).toEqual(TABLE.map(([, t]) => t.kind !== "never"));
    }
    going.abort();
    await turns(3);
    expect(woke).toEqual(TABLE.map(() => true));
  };

  it("`sleep` on both clocks: over at once when past, after its timer, and never when never", async () => {
    await sleeps(REAL_CLOCK, () => real(20));
    const clock = new TestClock(false);
    await sleeps(
      clock,
      async () => {
        clock.advance(1);
        await turns(3);
      },
      async () => {
        clock.advance(MAX_TIMER_MS - 2);
        await turns(3);
        expect(clock.now() - T0).toBe(MAX_TIMER_MS - 1);
        clock.advance(1);
        await turns(3);
      },
    );
  });

  it("`every` on both clocks: a period past or never ticks not at all; any other, each whole period", () => {
    const ticks = (
      clock: Clock,
      run: () => void,
      table: ReadonlyArray<readonly [number, Timer]> = TABLE,
    ) => {
      const going = new AbortController();
      const n = table.map(() => 0);
      table.forEach(([ms], i) => {
        clock.every(
          ms,
          () => {
            n[i] = (n[i] ?? 0) + 1;
          },
          going.signal,
        );
      });
      run();
      going.abort();
      return table.map(([ms], i) => [ms, n[i]]);
    };
    // The longest periods first tick at the longest timer; a fraction's at its whole millisecond.
    const far = TABLE.filter(([ms]) => ms > 2 ** 30);
    const farTicks = (clock: Clock, advance: (ms: number) => void) =>
      ticks(clock, () => advance(MAX_TIMER_MS - 1), far).concat(
        ticks(clock, () => advance(MAX_TIMER_MS), far),
      );
    const wantFar = [
      ...far.map(([ms]) => [ms, 0]),
      ...far.map(([ms, t]) => [ms, t.kind === "in" ? 1 : 0]),
    ];
    const want = TABLE.map(([ms]) => [ms, SMALL.has(ms) ? 10 : 0]);
    const half: ReadonlyArray<readonly [number, Timer]> = [[0.5, { kind: "in", ms: 1 }]];
    // A period under a millisecond would tick without end under fake timers: fail, never hang.
    expect(platformDelays().intervals).toEqual([1, MAX_TIMER_MS, MAX_TIMER_MS]);
    vi.useFakeTimers();
    expect(ticks(REAL_CLOCK, () => vi.advanceTimersByTime(10))).toEqual(want);
    expect(farTicks(REAL_CLOCK, (ms) => vi.advanceTimersByTime(ms))).toEqual(wantFar);
    vi.useRealTimers();
    const clock = new TestClock(false);
    expect(ticks(clock, () => clock.advance(10))).toEqual(want);
    expect(farTicks(clock, (ms) => clock.advance(ms))).toEqual(wantFar);
    expect(ticks(clock, () => clock.advance(0.5), half)).toEqual([[0.5, 0]]);
    expect(clock.polls()).toBe(0);
  });

  // Review 9, Section F: R9-HA1 and the two clock mutants that only hung (no `Math.ceil` in
  // `timer`; a raw period in `REAL_CLOCK.every`).
  it("REAL_CLOCK passes whole, clamped delays to setTimeout and setInterval", () => {
    const { timeouts, intervals } = platformDelays();
    expect(timeouts).toEqual([1, MAX_TIMER_MS, MAX_TIMER_MS]);
    expect(intervals).toEqual([1, MAX_TIMER_MS, MAX_TIMER_MS]);
  });

  // Review 9, R9-HA3: a time already past asks no clock.
  it("`after` asks no clock for a time already past", () => {
    const spy = { after: vi.fn((_ms: number) => new AbortController().signal) };
    for (const [ms, t] of TABLE)
      expect([ms, abortsAfter(spy, ms).aborted]).toEqual([ms, t.kind === "past"]);
    expect(spy.after.mock.calls.map(([ms]) => ms)).toEqual(
      TABLE.filter(([, t]) => t.kind !== "past").map(([ms]) => ms),
    );
  });
});
