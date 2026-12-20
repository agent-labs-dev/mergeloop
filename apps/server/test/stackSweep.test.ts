// One alarm's pass over the stack runs that owe something (`StackSweep.ts`): bounded in runs, in
// GitHub requests and in time, the due runs oldest-due first, its next time the soonest of its
// runs' and past the clock as it ends, and never failing.
import { describe, expect, it } from "@effect/vitest";
import { RequestCount } from "@mergeloop/github";
import type { Swept } from "@mergeloop/requester";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { ALARM_FLOOR_MS, RETRY_FIRST_MS, RETRY_MAX_MS } from "../src/Hosted.ts";
import {
  failingAfter,
  heldUntil,
  retryWait,
  runStackSweep,
  SWEEP_GITHUB_REQUESTS,
  SWEEP_RUNS,
  SWEEP_WALL_MS,
  type Sweeper,
} from "../src/StackSweep.ts";

const NOW = 1_000;
const ids = (n: number) => Array.from({ length: n }, (_, i) => `R/main/${i + 1}/1/0`);

/** A sweeper whose runs are all due at `NOW`, each swept as `sweep` says. */
const allDue = (sweep: (id: string) => Effect.Effect<Swept, unknown>): Effect.Effect<Sweeper> =>
  Effect.succeed({ dueAt: () => Effect.succeed(NOW), sweepDue: (id) => sweep(id) });

describe("an alarm's sweep of the stack runs owing", () => {
  it.effect("sweeps at most its runs an alarm: the rest are due a minute on", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const asked: Array<string> = [];
      const next = yield* runStackSweep(
        ids(SWEEP_RUNS + 5),
        NOW,
        allDue((id) =>
          Effect.sync(() => {
            asked.push(id);
            return { next: NOW + 10 * RETRY_FIRST_MS, ran: true };
          }),
        ),
      );
      expect([asked, next]).toEqual([ids(SWEEP_RUNS), Option.some(NOW + RETRY_FIRST_MS)]);
    }),
  );

  it.effect("sweeps none not due, and answers the soonest due of them", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const swept: Array<string> = [];
      const next = yield* runStackSweep(
        ids(SWEEP_RUNS + 5),
        NOW,
        Effect.succeed({
          dueAt: (id) => Effect.succeed(NOW + 5_000 + ids(SWEEP_RUNS + 5).indexOf(id)),
          sweepDue: (id) =>
            Effect.sync(() => {
              swept.push(id);
              return { next: undefined, ran: true };
            }),
        }),
      );
      expect([swept, next]).toEqual([[], Option.some(NOW + 5_000)]);
    }),
  );

  it.effect("sweeps the due runs oldest-due first, so the last by id is not left behind", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const all = ids(SWEEP_RUNS + 1);
      const swept: Array<string> = [];
      yield* runStackSweep(
        all,
        NOW,
        Effect.succeed({
          // The last by id has waited longest.
          dueAt: (id) => Effect.succeed(id === all.at(-1) ? 0 : NOW),
          sweepDue: (id) =>
            Effect.sync(() => {
              swept.push(id);
              return { next: undefined, ran: true };
            }),
        }),
      );
      expect([swept[0], swept.length]).toEqual([all.at(-1), SWEEP_RUNS]);
    }),
  );

  it.effect("goes on past a run whose sweep failed, which is due again a minute on", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const swept: Array<string> = [];
      const [first, second] = ids(2);
      const next = yield* runStackSweep(
        ids(2),
        NOW,
        allDue((id) =>
          id === first
            ? Effect.fail(new Error("the runner's store is busy"))
            : Effect.sync(() => {
                swept.push(id);
                return { next: undefined, ran: true };
              }),
        ),
      );
      expect([swept, next]).toEqual([[second], Option.some(NOW + RETRY_FIRST_MS)]);
    }),
  );

  it.effect("answers none where every run settled, and floors one due at once", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const settled = yield* runStackSweep(
        ids(3),
        NOW,
        allDue(() => Effect.succeed({ next: undefined, ran: true })),
      );
      const atOnce = yield* runStackSweep(
        ids(1),
        NOW,
        allDue(() => Effect.succeed({ next: NOW, ran: true })),
      );
      expect([settled, atOnce]).toEqual([Option.none(), Option.some(NOW + ALARM_FLOOR_MS)]);
    }),
  );

  /** The pass over `of`, its sweeper or its sweep hanging until the pass runs past its time. */
  const pastItsTime = (of: (began: () => void) => Effect.Effect<Sweeper>) =>
    Effect.gen(function* () {
      const began = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        runStackSweep(
          ids(2),
          NOW,
          of(() => Deferred.doneUnsafe(began, Effect.void)),
        ),
      );
      yield* Deferred.await(began);
      yield* TestClock.adjust(SWEEP_WALL_MS + 1);
      return [yield* Fiber.join(fiber), yield* Clock.currentTimeMillis] as const;
    });

  it.effect("answers past the clock as it ends: a pass past its time, a minute after that", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const [next, ended] = yield* pastItsTime((began) =>
        allDue(() => Effect.andThen(Effect.sync(began), Effect.never)),
      );
      expect(next).toEqual(Option.some(NOW + SWEEP_WALL_MS + RETRY_FIRST_MS));
      expect(Option.getOrThrow(next)).toBeGreaterThan(ended);
    }),
  );

  it.effect("builds its sweeper within its time: one that hangs, or fails, retries its runs", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const [hung] = yield* pastItsTime((began) =>
        Effect.andThen(Effect.sync(began), Effect.never),
      );
      expect(hung).toEqual(Option.some(NOW + SWEEP_WALL_MS + RETRY_FIRST_MS));
      yield* TestClock.setTime(NOW);
      const failing = yield* runStackSweep(ids(2), NOW, Effect.fail(new Error("D1 is down")));
      expect(failing).toEqual(Option.some(NOW + RETRY_FIRST_MS));
    }),
  );

  it.effect("retries a run whose due time could not be read, sweeping the rest", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const [first, second] = ids(2);
      const swept: Array<string> = [];
      const next = yield* runStackSweep(
        ids(2),
        NOW,
        Effect.succeed({
          dueAt: (id) =>
            id === first ? Effect.fail(new Error("the record is unreadable")) : Effect.succeed(NOW),
          sweepDue: (id) =>
            Effect.sync(() => {
              swept.push(id);
              return { next: undefined, ran: true };
            }),
        }),
      );
      expect([swept, next]).toEqual([[second], Option.some(NOW + RETRY_FIRST_MS)]);
    }),
  );

  it("holds the sweep until the limit lifts, and never sooner than the floor", () => {
    expect(heldUntil(NOW + 600_000, NOW)).toBe(NOW + 600_000);
    expect(heldUntil(NOW + 10, NOW)).toBe(NOW + ALARM_FLOOR_MS);
  });

  it.effect("floors its time from the clock as a slow pass ends, though it did not time out", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const fiber = yield* Effect.forkChild(
        runStackSweep(
          ids(1),
          NOW,
          allDue(() => Effect.as(Effect.sleep(5_000), { next: NOW + 2_000, ran: true })),
        ),
      );
      yield* TestClock.adjust(5_000);
      expect(yield* Fiber.join(fiber)).toEqual(Option.some(NOW + 5_000 + ALARM_FLOOR_MS));
    }),
  );

  it.effect("sweeps none whose due time says it owes nothing, and retries none of them", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const swept: Array<string> = [];
      const next = yield* runStackSweep(
        ids(2),
        NOW,
        Effect.succeed({
          dueAt: () => Effect.succeed(undefined),
          sweepDue: (id) =>
            Effect.sync(() => {
              swept.push(id);
              return { next: undefined, ran: true };
            }),
        }),
      );
      expect([swept, next]).toEqual([[], Option.none()]);
    }),
  );

  it.effect("counts a run it did not sweep against none of the alarm's runs", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const all = ids(SWEEP_RUNS + 1);
      const swept: Array<string> = [];
      yield* runStackSweep(
        all,
        NOW,
        allDue((id) =>
          Effect.sync(() => {
            swept.push(id);
            return { next: undefined, ran: id !== all[0] };
          }),
        ),
      );
      expect(swept).toEqual(all);
    }),
  );

  it("waits a minute after a first failure, doubling with each in a row, up to half an hour", () => {
    expect([-1, 0, 1, 2, 3, 6, 40].map(retryWait)).toEqual([
      RETRY_FIRST_MS,
      RETRY_FIRST_MS,
      RETRY_FIRST_MS,
      2 * RETRY_FIRST_MS,
      4 * RETRY_FIRST_MS,
      RETRY_MAX_MS,
      RETRY_MAX_MS,
    ]);
  });

  it("counts its failures in a row from the first, and forgets them at the first that runs", () => {
    const first = failingAfter(Option.none(), true, 5);
    const second = failingAfter(first, true, 9);
    expect([first, second, failingAfter(second, false, 12)]).toEqual([
      Option.some({ since: 5, count: 1 }),
      Option.some({ since: 5, count: 2 }),
      Option.none(),
    ]);
  });

  it.effect("counts each failure of a pass, and waits as long as it is told for what failed", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const failures = { count: 0 };
      const [first] = ids(3);
      const next = yield* runStackSweep(
        ids(3),
        NOW,
        Effect.succeed({
          dueAt: (id) =>
            id === first ? Effect.fail(new Error("the record is unreadable")) : Effect.succeed(NOW),
          sweepDue: () => Effect.fail(new Error("the runner's store is busy")),
        }),
        4 * RETRY_FIRST_MS,
        failures,
      );
      expect([failures.count, next]).toEqual([3, Option.some(NOW + 4 * RETRY_FIRST_MS)]);
      const built = { count: 0 };
      yield* runStackSweep(
        ids(1),
        NOW,
        Effect.fail(new Error("D1 is down")),
        RETRY_FIRST_MS,
        built,
      );
      expect(built.count).toBe(1);
    }),
  );

  it.effect("leaves the runs past its bound due a minute on, whatever it waits for a failure", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const next = yield* runStackSweep(
        ids(SWEEP_RUNS + 1),
        NOW,
        allDue(() => Effect.succeed({ next: undefined, ran: true })),
        4 * RETRY_FIRST_MS,
      );
      expect(next).toEqual(Option.some(NOW + RETRY_FIRST_MS));
    }),
  );

  it.effect("keeps the cause of its last failure: a due time unread, or a pass cut short", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const unread: { count: number; detail?: string } = { count: 0 };
      yield* runStackSweep(
        ids(1),
        NOW,
        Effect.succeed({
          dueAt: () => Effect.fail(new Error("the record is unreadable")),
          sweepDue: () => Effect.succeed({ next: undefined, ran: true }),
        }),
        RETRY_FIRST_MS,
        unread,
      );
      expect(unread.detail).toContain("the record is unreadable");
      const unbuilt: { count: number; detail?: string } = { count: 0 };
      yield* runStackSweep(
        ids(1),
        NOW,
        Effect.fail(new Error("D1 is down")),
        RETRY_FIRST_MS,
        unbuilt,
      );
      expect(unbuilt.detail).toContain("D1 is down");
    }),
  );

  it.effect("sends its GitHub requests on a counter of its own, bounded", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const seen: Array<number | undefined> = [];
      yield* runStackSweep(
        ids(1),
        NOW,
        allDue(() =>
          RequestCount.use((c) =>
            Effect.sync(() => {
              seen.push(c.limit);
              return { next: undefined, ran: true };
            }),
          ),
        ),
      ).pipe(Effect.provideService(RequestCount, { count: 0 }));
      expect(seen).toEqual([SWEEP_GITHUB_REQUESTS]);
    }),
  );
});
