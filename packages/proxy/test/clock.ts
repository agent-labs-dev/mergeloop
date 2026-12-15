// A clock for the handler's tests that moves only when told, so no test waits on the machine's own
// time or races it. `sleep` and `after` are timers on it; `advance` moves it and fires those due.
// With `auto`, a sleep moves the clock to its own end once the step that started it has run, so a
// call waiting for room goes through its waits at once; without it, only the test moves it. Each
// length of wait is what the handler's one clock contract (`timer`) says, as `REAL_CLOCK`'s is.
import { type Clock, timer } from "../src/handler.ts";

/**
 * The tests' instant, their deadlines counted from it: long past the machine's own, so a deadline
 * read from the machine's clock instead of this one has already gone, and a test says so.
 */
export const T0 = 1_000_000_000_000;

interface Due {
  readonly at: number;
  readonly fire: () => void;
}

export class TestClock implements Clock {
  t = T0;
  /** Sleeps begun, and `after` signals made: for a test to wait until the handler is at one. */
  sleeps = 0;
  afters = 0;
  private timers: Array<Due> = [];
  private readonly auto: boolean;
  constructor(auto = true) {
    this.auto = auto;
  }

  readonly now = () => this.t;

  readonly after = (ms: number): AbortSignal => {
    this.afters++;
    const t = timer(ms);
    const c = new AbortController();
    if (t.kind === "past") c.abort();
    else if (t.kind === "in") this.timers.push({ at: this.t + t.ms, fire: () => c.abort() });
    return c.signal;
  };

  readonly sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      this.sleeps++;
      const t = timer(ms);
      if (signal.aborted || t.kind === "past") return resolve();
      let due: Due | undefined;
      const done = () => {
        signal.removeEventListener("abort", done);
        this.timers = this.timers.filter((x) => x !== due);
        resolve();
      };
      signal.addEventListener("abort", done, { once: true });
      // Never: only the signal ends it.
      if (t.kind === "never") return;
      const at = this.t + t.ms;
      due = { at, fire: done };
      this.timers.push(due);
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
    const t = timer(ms);
    // A period past or never ticks not at all: never in a loop that does not move the clock.
    if (t.kind !== "in") return;
    this.ticking.add(signal);
    const at = (from: number): Due => ({
      at: from + t.ms,
      fire: () => {
        if (signal.aborted) return;
        tick();
        // Every whole period ticks, as the platform's interval does, however far one advance goes.
        this.timers.push(at(from + t.ms));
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
