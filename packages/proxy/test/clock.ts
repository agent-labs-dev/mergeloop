// A clock for the handler's tests that moves only when told, so no test waits on the machine's own
// time or races it. `sleep` and `after` are timers on it; `advance` moves it and fires those due.
// With `auto`, a sleep moves the clock to its own end once the step that started it has run, so a
// call waiting for room goes through its waits at once; without it, only the test moves it.
import type { Clock } from "../src/handler.ts";

/**
 * The tests' instant, their deadlines counted from it: long past the machine's own, so a deadline
 * read from the machine's clock instead of this one has already gone, and a test says so.
 */
export const T0 = 1_000_000_000_000;

interface Timer {
  readonly at: number;
  readonly fire: () => void;
}

export class TestClock implements Clock {
  t = T0;
  /** Sleeps begun, and `after` signals made: for a test to wait until the handler is at one. */
  sleeps = 0;
  afters = 0;
  private timers: Array<Timer> = [];
  private readonly auto: boolean;
  constructor(auto = true) {
    this.auto = auto;
  }

  readonly now = () => this.t;

  readonly after = (ms: number): AbortSignal => {
    this.afters++;
    const c = new AbortController();
    if (ms <= 0) c.abort();
    else this.timers.push({ at: this.t + ms, fire: () => c.abort() });
    return c.signal;
  };

  readonly sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      this.sleeps++;
      if (signal.aborted) return resolve();
      const at = this.t + ms;
      const done = () => {
        signal.removeEventListener("abort", done);
        this.timers = this.timers.filter((x) => x !== timer);
        resolve();
      };
      const timer: Timer = { at, fire: done };
      this.timers.push(timer);
      signal.addEventListener("abort", done, { once: true });
      // The step that slept has run: its wait is over at once, as far as this clock goes.
      if (this.auto) queueMicrotask(() => this.advance(Math.max(0, at - this.t)));
    });

  /** The ticks still running (`every`): none should be once a call has ended. */
  private readonly ticking = new Set<AbortSignal>();
  polls(): number {
    return [...this.ticking].filter((s) => !s.aborted).length;
  }

  /** A tick every `ms`, from now, until `signal` aborts: moved only by `advance`, never by a sleep. */
  readonly every = (ms: number, tick: () => void, signal: AbortSignal) => {
    this.ticking.add(signal);
    const at = (from: number): Timer => ({
      at: from + ms,
      fire: () => {
        if (signal.aborted) return;
        tick();
        this.timers.push(at(this.t));
      },
    });
    if (!signal.aborted) this.timers.push(at(this.t));
  };

  /** Moves the clock `ms` on, firing every timer due by then, in order. */
  advance(ms: number) {
    this.t += ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= this.t).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) return;
      this.timers = this.timers.filter((x) => x !== due);
      due.fire();
    }
  }
}
