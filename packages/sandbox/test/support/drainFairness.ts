// The drain under a slow, failing or dying port, generated over call durations, retry counts and
// due times that cross every time the package counts by (`./times.ts`), each step of `retryAfter`
// and its cap among them. In each case, among the commands due, none is tried a second time
// before every other one due has been tried once; none is tried before its retry; a start waiting
// on the drain is let go after at most one call to each command owed; and the drain ends once the
// port answers, with nothing owed due.
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import type * as J from "../../src/job.ts";
import * as O from "../../src/RunnerObject.ts";
import * as R from "../../src/runner.ts";
import { CROSSINGS } from "./times.ts";

/** No time, a moment, and every time the package counts by crossed. */
export const DURATIONS = [...new Set([0, 1, ...CROSSINGS])];
export const TRIES = [0, 1, 2, 3, 4, 5, 6, 7];
export const OUTCOMES = ["fails twice", "dies once", "fails until the port recovers"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** A start, which waits on the drain to answer. */
const request: J.Request = {
  requesterTag: "queue",
  installationId: 7,
  repoId: 42,
  requesterId: "w1",
  prNumber: 5,
  expectedHead: "head0",
  task: "review",
  agent: true,
  publishMode: "move",
};

/** After this many calls in all the port answers every call. */
const RECOVERS_AFTER = 40;
/** How many clock steps a case may take before its drain is called stuck. */
const STEPS_MAX = 5_000;

export type Case = {
  readonly durationMs: number;
  readonly tries: number;
  readonly outcome: Outcome;
  /** The others owed beside it: their call, tries, and how long until they are due. */
  readonly others: ReadonlyArray<{ durationMs: number; tries: number; dueInMs: number }>;
};

/** Every case: each duration, tries and outcome, with two others drawn from a fixed seed. */
export const cases = (): Array<Case> => {
  let seed = 0x5eed;
  const pick = <A>(xs: ReadonlyArray<A>) => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return xs[seed % xs.length] as A;
  };
  const out: Array<Case> = [];
  for (const durationMs of DURATIONS)
    for (const tries of TRIES)
      for (const outcome of OUTCOMES) {
        const others = [0, 1].map(() => {
          const t = pick(TRIES);
          const step = O.retryAfter(t);
          return {
            durationMs: pick(DURATIONS),
            tries: t,
            dueInMs: pick([
              0,
              0,
              R.STOP_TICK_MS - 1,
              R.STOP_TICK_MS,
              R.STOP_TICK_MS + 1,
              step - 1,
              step,
              step + 1,
            ]),
          };
        });
        out.push({ durationMs, tries, outcome, others });
      }
  return out;
};

type Call = { id: number; at: number; owed: ReadonlyArray<O.Owed>; retryAt: number };

/** Runs one case; what it breaks, as text, empty if nothing. */
export const run = (c: Case) =>
  Effect.gen(function* () {
    const t0 = yield* Clock.currentTimeMillis;
    const rows: Array<O.Owed> = [
      { id: 1, command: { _tag: "Revoke", attempt: 1 }, at: t0, tries: c.tries },
      ...c.others.map((o, i) => ({
        id: 2 + i,
        command: { _tag: "ReleaseLease", attempt: 1 + i } as O.Action,
        at: t0 + o.dueInMs,
        tries: o.tries,
      })),
    ];
    const durationOf = new Map([
      [1, c.durationMs],
      ...c.others.map((o, i) => [2 + i, o.durationMs] as const),
    ]);
    const s = { owed: rows, alarm: null as number | null, last: 1 };
    const lock = Semaphore.makeUnsafe(1);
    const storage: O.Storage = {
      job: Effect.succeed(undefined),
      putJob: () => Effect.void,
      owed: Effect.sync(() => [...s.owed]),
      owe: () => Effect.void,
      retry: (id, at) =>
        Effect.sync(() => {
          s.owed = s.owed.map((o) => (o.id === id ? { ...o, at, tries: o.tries + 1 } : o));
        }),
      strike: (id) =>
        Effect.sync(() => {
          s.owed = s.owed.filter((o) => o.id !== id);
        }),
      lastAttempt: Effect.sync(() => s.last),
      setLastAttempt: (n) =>
        Effect.sync(() => {
          s.last = n;
        }),
      purge: () => Effect.void,
      transaction: (e) => Semaphore.withPermit(lock, e),
    };
    const alarm: O.Alarm = {
      get: Effect.sync(() => s.alarm),
      set: (at) =>
        Effect.sync(() => {
          s.alarm = at;
        }),
      delete: Effect.sync(() => {
        s.alarm = null;
      }),
    };
    const calls: Array<Call> = [];
    const callsOf = new Map<number, number>();
    let wakeAt: number | undefined;
    const idOf = (a: O.Action) => (a._tag === "Revoke" ? 1 : 1 + a.attempt);
    const world: O.World = {
      run: (a) =>
        Effect.gen(function* () {
          const id = idOf(a);
          const now = yield* Clock.currentTimeMillis;
          const row = s.owed.find((o) => o.id === id);
          calls.push({ id, at: now, owed: [...s.owed], retryAt: row?.at ?? Infinity });
          const n = (callsOf.get(id) ?? 0) + 1;
          callsOf.set(id, n);
          const ms = durationOf.get(id) ?? 0;
          if (ms > 0) {
            wakeAt = now + ms;
            yield* Effect.sleep(ms);
            wakeAt = undefined;
          }
          if (calls.length > RECOVERS_AFTER || id !== 1) return undefined;
          if (c.outcome === "fails twice" && n <= 2) return yield* Effect.fail("not answered");
          if (c.outcome === "dies once" && n === 1) return yield* Effect.die("the call died");
          if (c.outcome === "fails until the port recovers")
            return yield* Effect.fail("not answered");
          return undefined;
        }),
    };
    const obj = yield* O.serve(storage, alarm, world);
    let done = false;
    yield* Effect.forkChild(
      Effect.ensuring(
        Effect.exit(obj.alarm),
        Effect.sync(() => (done = true)),
      ),
    );
    // A start, made while the first call of the drain is in flight, waits on the drain.
    let waiter: { from: number; owed: number; to?: number } | undefined;
    const wrong: Array<string> = [];
    for (let step = 0; !done; step++) {
      if (step >= STEPS_MAX) {
        wrong.push(`the drain had not ended after ${calls.length} calls`);
        break;
      }
      if (waiter === undefined && calls.length > 0) {
        const w = { from: calls.length, owed: s.owed.length } as {
          from: number;
          owed: number;
          to?: number;
        };
        waiter = w;
        yield* Effect.forkChild(
          Effect.ensuring(
            Effect.exit(obj.start(request, "d")),
            Effect.sync(() => (w.to = calls.length)),
          ),
        );
      }
      const now = yield* Clock.currentTimeMillis;
      if (wakeAt !== undefined) yield* TestClock.adjust(Math.max(1, wakeAt - now));
      else yield* Effect.yieldNow;
    }
    // The drain ends only with nothing owed due.
    const end = yield* Clock.currentTimeMillis;
    for (const o of s.owed)
      if (done && (o.tries === 0 || o.at <= end))
        wrong.push(`the drain ended with command ${o.id} due`);
    if (waiter !== undefined) {
      if (waiter.to === undefined) wrong.push("a call waiting on the drain was never let go");
      else if (waiter.to - waiter.from > waiter.owed)
        wrong.push(
          `a call waiting on the drain was let go after ${waiter.to - waiter.from} calls, past ${waiter.owed}`,
        );
    }
    // None before the retry its last pick gave it.
    for (let j = 0; j < calls.length; j++) {
      const k = calls[j] as Call;
      const before = calls.slice(0, j).findLast((p) => p.id === k.id);
      if (before !== undefined && k.at < before.retryAt)
        wrong.push(
          `command ${k.id} tried at ${k.at - t0}, before its retry at ${before.retryAt - t0}`,
        );
    }
    // Fairness: between a command's call before last and its next, every other command due at its
    // last call, and still owed at its next, was tried.
    const idx = new Map<number, Array<number>>();
    for (const [i, k] of calls.entries()) idx.set(k.id, [...(idx.get(k.id) ?? []), i]);
    for (const [x, at] of idx)
      for (let n = 1; n < at.length; n++) {
        const p = n >= 2 ? (at[n - 2] as number) : -1;
        const i = at[n - 1] as number;
        const j = at[n] as number;
        const ci = calls[i] as Call;
        for (const y of ci.owed) {
          if (y.id === x || !(y.tries === 0 || y.at <= ci.at)) continue;
          if (!(calls[j] as Call).owed.some((o) => o.id === y.id)) continue;
          if (!calls.slice(p + 1, j).some((k) => k.id === y.id))
            wrong.push(
              `command ${x} tried again (call ${j}) before command ${y.id}, due at call ${i}`,
            );
        }
      }
    if (calls.length > RECOVERS_AFTER + 3 * 3) wrong.push(`${calls.length} calls`);
    return wrong;
  });
