// What one step of a job may read of what the agent or the repository shaped: bytes, entries and
// time, each with its bound. Every such read goes through its step's budget (a git's output, a
// verify command's, a directory listed, a file read), which is checked before each read and each
// entry, whatever the entry turns out to be, and spent by what each gives: an entry refused,
// skipped or failing spends one as well as one that is read. A step past any bound fails: `Spent`.
//
// Memory follows from it: a read never asks for more than the budget has left, plus one byte to
// tell a step that would go past it.

export type Bound = "bytes" | "entries" | "time";

export interface Bounds {
  readonly bytes: number;
  readonly entries: number;
  readonly ms: number;
}

export interface Budget {
  /** What the step is, as its failure names it. */
  readonly what: string;
  readonly bounds: Bounds;
  /** When its time is up, on `performance.now()`'s clock. */
  readonly until: number;
  bytes: number;
  entries: number;
}

/** A step past one of its bounds. */
export class Spent extends Error {
  readonly bound: Bound;
  constructor(b: Budget, bound: Bound) {
    super(
      bound === "time"
        ? `${b.what}: past ${b.bounds.ms / 1_000}s`
        : bound === "bytes"
          ? `${b.what}: past ${b.bounds.bytes} bytes`
          : `${b.what}: past ${b.bounds.entries} entries`,
    );
    this.bound = bound;
  }
}

export const of = (what: string, bounds: Bounds, now = performance.now()): Budget => ({
  what,
  bounds,
  until: now + bounds.ms,
  bytes: 0,
  entries: 0,
});

/** The bound past which the step is, if any: its time, its bytes or its entries. */
export const past = (b: Budget, now = performance.now()): Bound | undefined =>
  now > b.until
    ? "time"
    : b.bytes > b.bounds.bytes
      ? "bytes"
      : b.entries > b.bounds.entries
        ? "entries"
        : undefined;

/** Counts `n` bytes read: the bound now past, if any. */
export const spend = (b: Budget, n: number): Bound | undefined => {
  b.bytes += n;
  return past(b);
};

/** Before a read or an entry: fails if the step is past a bound. */
export const check = (b: Budget) => {
  const bound = past(b);
  if (bound !== undefined) throw new Spent(b, bound);
};

/**
 * The most a read may ask for: what is left, and one more, which tells a step past its bound from
 * one that has read all there is.
 */
export const readable = (b: Budget, want: number): number =>
  Math.max(0, Math.min(want, b.bounds.bytes - b.bytes + 1));

/** Counts `n` bytes read, failing past the bound. */
export const read = (b: Budget, n: number) => {
  const bound = spend(b, n);
  if (bound !== undefined) throw new Spent(b, bound);
};

/** Before an entry, whatever it turns out to be: counts it, failing past a bound. */
export const entry = (b: Budget) => {
  b.entries += 1;
  const bound = past(b);
  if (bound !== undefined) throw new Spent(b, bound);
};

/** How long the step has left. */
export const msLeft = (b: Budget, now = performance.now()): number => Math.max(0, b.until - now);
