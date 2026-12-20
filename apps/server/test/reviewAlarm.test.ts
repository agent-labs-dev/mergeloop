// The review's wake as a repository's alarm runs it (`ReviewAlarm.ts`): when it runs, what it
// comes to however it ends, and the alarm and failure count it asks for.
import { describe, expect, it } from "@effect/vitest";
import { MAX_RATE_LIMIT_SECS } from "@mergeloop/github";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import {
  ALARM_FLOOR_MS,
  heldAfter,
  keepEarlier,
  type Ran,
  RETRY_FIRST_MS,
  RETRY_MAX_MS,
} from "../src/Hosted.ts";
import {
  decodeReviewFailing,
  failingRow,
  finiteOrZero,
  limitCeiling,
  MAX_TIME_MS,
  REVIEW_WALL_MS,
  type ReviewFailing,
  ReviewWake,
  type ReviewWakeAnswer,
  reviewAlarmAfter,
  runReviewWake,
} from "../src/ReviewAlarm.ts";

const RAN: Ran = { kind: "ran", steps: [], next: Option.none() };
/** A wake answering `wake`'s time, no limit met. */
const given = (wake: (repoId: number) => Effect.Effect<Option.Option<number>, unknown>) =>
  answering((id) => Effect.map(wake(id), (next) => ({ next, limitedUntil: Option.none() })));
const answering = (wake: (repoId: number) => Effect.Effect<ReviewWakeAnswer, unknown>) =>
  Effect.provideService(ReviewWake, { wake: Option.some(wake) });
/** The reads of an object holding repository `id`, no limit ahead. */
const repo = (id: number) => ({
  repoId: Effect.succeed(Option.some(id)),
  limitUntil: Effect.succeed(0),
});
const wokeAt = (next: Option.Option<number>) => ({
  kind: "woke",
  next,
  limitedUntil: Option.none(),
});

describe("a review wake in an alarm", () => {
  it.effect("is off by default, and runs no read of the repository, nor of the clock", () =>
    Effect.gen(function* () {
      let read = 0;
      let ticks = 0;
      const base = yield* Clock.Clock;
      const counted = <A>(a: () => A) => {
        ticks++;
        return a();
      };
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: () => counted(() => base.currentTimeMillisUnsafe()),
        currentTimeMillis: Effect.sync(() => counted(() => base.currentTimeMillisUnsafe())),
        currentTimeNanosUnsafe: () => counted(() => base.currentTimeNanosUnsafe()),
        currentTimeNanos: Effect.sync(() => counted(() => base.currentTimeNanosUnsafe())),
        monotonicTimeNanosUnsafe: () => counted(() => base.monotonicTimeNanosUnsafe()),
        monotonicTimeNanos: Effect.sync(() => counted(() => base.monotonicTimeNanosUnsafe())),
        sleep: (d) => base.sleep(d),
      };
      const woke = yield* runReviewWake(RAN, {
        repoId: Effect.sync(() => {
          read++;
          return Option.some(42);
        }),
        limitUntil: Effect.sync(() => {
          read++;
          return 0;
        }),
      }).pipe(Effect.provideService(Clock.Clock, clock));
      expect(woke).toEqual({ kind: "off" });
      expect(read).toBe(0);
      expect(ticks).toBe(0);
      // The same clock, read once the wake runs: it counts.
      yield* given(() => Effect.succeed(Option.none()))(runReviewWake(RAN, repo(42))).pipe(
        Effect.provideService(Clock.Clock, clock),
      );
      expect(ticks).toBeGreaterThan(0);
    }),
  );

  it.effect("is off where the queue's alarm failed or had nothing to run", () =>
    Effect.gen(function* () {
      let woke = 0;
      const wake = given(() =>
        Effect.sync(() => {
          woke++;
          return Option.some(5);
        }),
      );
      const failed: Ran = { kind: "failed", failure: "store", detail: "busy" };
      const idle: Ran = { kind: "idle", why: "off" };
      expect(yield* wake(runReviewWake(failed, repo(42)))).toEqual({ kind: "off" });
      expect(yield* wake(runReviewWake(idle, repo(42)))).toEqual({ kind: "off" });
      expect(woke).toBe(0);
    }),
  );

  it.effect("wakes the repository it holds and answers its next time", () =>
    Effect.gen(function* () {
      const asked: Array<number> = [];
      const woke = yield* given((id) =>
        Effect.sync(() => {
          asked.push(id);
          return Option.some(7_000);
        }),
      )(runReviewWake(RAN, repo(42)));
      expect(woke).toEqual(wokeAt(Option.some(7_000)));
      expect(asked).toEqual([42]);
    }),
  );

  it.effect("answers no time, and wakes nothing, where the object holds no repository", () =>
    Effect.gen(function* () {
      let woke = 0;
      const r = yield* given(() =>
        Effect.sync(() => {
          woke++;
          return Option.some(5);
        }),
      )(
        runReviewWake(RAN, {
          repoId: Effect.succeed(Option.none()),
          limitUntil: Effect.succeed(0),
        }),
      );
      expect(r).toEqual(wokeAt(Option.none()));
      expect(woke).toBe(0);
    }),
  );

  it.effect("answers failed, never failing, however it ends", () =>
    Effect.gen(function* () {
      const ends = [
        () => Effect.fail(new Error("the store is busy")),
        () => Effect.die(new Error("a defect")),
        () => Effect.interrupt,
      ];
      for (const end of ends) {
        const r = yield* given(end)(runReviewWake(RAN, repo(42)));
        expect(r.kind).toBe("failed");
      }
      const unread = yield* given(() => Effect.succeed(Option.none()))(
        runReviewWake(RAN, {
          repoId: Effect.fail(new Error("no meta")),
          limitUntil: Effect.succeed(0),
        }),
      );
      expect(unread.kind).toBe("failed");
      const noLimit = yield* given(() => Effect.succeed(Option.none()))(
        runReviewWake(RAN, {
          repoId: Effect.succeed(Option.some(42)),
          limitUntil: Effect.fail(new Error("no meta")),
        }),
      );
      expect(noLimit.kind).toBe("failed");
    }),
  );

  it.effect("is held, waking nothing, while GitHub's limit the queue keeps is ahead", () =>
    Effect.gen(function* () {
      let woke = 0;
      const wake = given(() =>
        Effect.sync(() => {
          woke++;
          return Option.some(5);
        }),
      );
      yield* TestClock.setTime(1_000);
      const at = (until: number) =>
        wake(runReviewWake(RAN, { ...repo(42), limitUntil: Effect.succeed(until) }));
      expect(yield* at(60_000)).toEqual({ kind: "held", until: 60_000 });
      expect(woke).toBe(0);
      // Lifted at now, or before: it runs.
      expect((yield* at(1_000)).kind).toBe("woke");
      expect(woke).toBe(1);
    }),
  );

  it.effect("answers the limit it met, where GitHub said when", () =>
    Effect.gen(function* () {
      const r = yield* answering(() =>
        Effect.succeed({ next: Option.some(90_000), limitedUntil: Option.some(90_000) }),
      )(runReviewWake(RAN, repo(42)));
      expect(r).toEqual({
        kind: "woke",
        next: Option.some(90_000),
        limitedUntil: Option.some(90_000),
      });
    }),
  );

  it.effect("answers failed where its answer holds a time that is not one", () =>
    Effect.gen(function* () {
      const answered = (next: Option.Option<number>, limitedUntil: Option.Option<number>) =>
        answering(() => Effect.succeed({ next, limitedUntil }))(runReviewWake(RAN, repo(42)));
      for (const t of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        -Number.POSITIVE_INFINITY,
        MAX_TIME_MS + 1,
        -MAX_TIME_MS - 1,
      ]) {
        const next = yield* answered(Option.some(t), Option.none());
        expect(next.kind, `next ${t}`).toBe("failed");
        expect(next.kind === "failed" && next.detail, `next ${t}`).toContain("not one");
        const limit = yield* answered(Option.none(), Option.some(t));
        expect(limit.kind, `limit ${t}`).toBe("failed");
      }
      // A time past, or before the epoch, or the latest an alarm takes: a time, floored later.
      for (const t of [-MAX_TIME_MS, -5_000, 0, MAX_TIME_MS])
        expect((yield* answered(Option.some(t), Option.some(t))).kind, `${t}`).toBe("woke");
    }),
  );

  it.effect("answers failed when it runs past its time, and not before", () =>
    Effect.gen(function* () {
      const slow = given(() => Effect.as(Effect.sleep(REVIEW_WALL_MS - 1), Option.some(1)));
      const inTime = yield* Effect.forkChild(slow(runReviewWake(RAN, repo(42))));
      yield* TestClock.adjust(REVIEW_WALL_MS - 1);
      expect(yield* Fiber.join(inTime)).toEqual(wokeAt(Option.some(1)));
      const late = yield* Effect.forkChild(given(() => Effect.never)(runReviewWake(RAN, repo(42))));
      yield* TestClock.adjust(REVIEW_WALL_MS);
      const r = yield* Fiber.join(late);
      expect(r.kind).toBe("failed");
      expect(r.kind === "failed" && r.detail).toContain("ran past its 2 minutes");
    }),
  );
});

describe("the alarm a review wake asks for", () => {
  const NOW = 10_000;
  const was = (count: number): Option.Option<ReviewFailing> => Option.some({ since: 500, count });

  it("off: none, and no failure", () => {
    expect(reviewAlarmAfter(NOW, { kind: "off" }, was(3))).toEqual({
      at: null,
      failing: Option.none(),
    });
  });

  it("held: when the limit lifts, floored, its failures as they were", () => {
    expect(reviewAlarmAfter(NOW, { kind: "held", until: 70_000 }, was(2))).toEqual({
      at: 70_000,
      failing: was(2),
    });
    expect(reviewAlarmAfter(NOW, { kind: "held", until: NOW }, Option.none())).toEqual({
      at: NOW + ALARM_FLOOR_MS,
      failing: Option.none(),
    });
  });

  it("woke: its time, floored, and its failures gone", () => {
    const woke = (next: Option.Option<number>) =>
      reviewAlarmAfter(NOW, { kind: "woke", next, limitedUntil: Option.none() }, was(2));
    expect(woke(Option.some(50_000))).toEqual({ at: 50_000, failing: Option.none() });
    expect(woke(Option.some(NOW + ALARM_FLOOR_MS))).toEqual({
      at: NOW + ALARM_FLOOR_MS,
      failing: Option.none(),
    });
    expect(woke(Option.some(NOW))).toEqual({ at: NOW + ALARM_FLOOR_MS, failing: Option.none() });
    expect(woke(Option.none())).toEqual({ at: null, failing: Option.none() });
  });

  it("failed: counted from now, retried a minute on, doubled up to half an hour", () => {
    const failed = (f: Option.Option<ReviewFailing>) =>
      reviewAlarmAfter(NOW, { kind: "failed", detail: "busy" }, f);
    expect(failed(Option.none())).toEqual({
      at: NOW + RETRY_FIRST_MS,
      failing: Option.some({ since: NOW, count: 1 }),
    });
    expect(failed(was(1))).toEqual({
      at: NOW + 2 * RETRY_FIRST_MS,
      failing: Option.some({ since: 500, count: 2 }),
    });
    expect(failed(was(2)).at).toBe(NOW + 4 * RETRY_FIRST_MS);
    expect(failed(was(4)).at).toBe(NOW + 16 * RETRY_FIRST_MS);
    expect(failed(was(5)).at).toBe(NOW + RETRY_MAX_MS);
    expect(failed(was(1_000)).at).toBe(NOW + RETRY_MAX_MS);
  });

  it("reads its count as it stored it, and nothing else", () => {
    expect(decodeReviewFailing(JSON.stringify({ since: 1, count: 2 }))).toEqual(
      Option.some({ since: 1, count: 2 }),
    );
    expect(decodeReviewFailing("")).toEqual(Option.none());
    expect(decodeReviewFailing("{}")).toEqual(Option.none());
  });
});

describe("what the alarm keeps of a wake", () => {
  it("a limit: a day ahead at most, as GitHub's own are", () => {
    const DAY = MAX_RATE_LIMIT_SECS * 1000;
    expect(DAY).toBe(86_400_000);
    expect(limitCeiling(5_000, 1_000)).toBe(5_000);
    expect(limitCeiling(1_000 + DAY, 1_000)).toBe(1_000 + DAY);
    expect(limitCeiling(1_000 + DAY + 1, 1_000)).toBe(1_000 + DAY);
  });

  it("a stored time: 0 for none, or for anything that is not one", () => {
    expect(finiteOrZero(Option.some("60000"))).toBe(60_000);
    expect(finiteOrZero(Option.some(String(MAX_TIME_MS)))).toBe(MAX_TIME_MS);
    for (const v of [
      "not a number",
      "Infinity",
      "NaN",
      "1e300",
      String(MAX_TIME_MS + 1),
      String(-MAX_TIME_MS - 1),
    ])
      expect(finiteOrZero(Option.some(v)), v).toBe(0);
    expect(finiteOrZero(Option.none())).toBe(0);
  });

  it("its count's row: empty for none", () => {
    expect(failingRow(Option.none())).toBe("");
    expect(failingRow(Option.some({ since: 1, count: 2 }))).toBe('{"since":1,"count":2}');
  });
});

describe("the review's commit, after the queue's", () => {
  /**
   * The alarm after both commits, as the alarm makes them: the queue's (`heldAfter` from what was
   * pending as the alarm fired, at `NOW`), a wake-up a delivery set meanwhile, then the review's
   * at `now2`, which takes the queue's left alarm as live (`armed`) as an alarm set since is.
   */
  const NOW = 1_000;
  const both = (o: {
    pending: number | null;
    queue: number | null;
    meanwhile: number | null;
    review: number | null;
    now2: number;
  }) => {
    let alarm = o.pending;
    let setSince = false;
    const at1 = heldAfter(o.queue, alarm, false, NOW);
    if (at1 !== null && at1 !== alarm) [alarm, setSince] = [at1, true];
    const armed = at1 !== null;
    if (o.meanwhile !== null) [alarm, setSince] = [keepEarlier(o.meanwhile, alarm), true];
    const standing = { alarm, live: armed || setSince };
    const at2 = heldAfter(o.review, alarm, setSince || armed, o.now2);
    if (at2 !== null && at2 !== alarm) alarm = at2;
    return { standing, alarm };
  };

  it("never sets the alarm later than one standing, nor unsets it, however long the wake ran", () => {
    let cells = 0;
    for (const pending of [null, NOW, 60_000])
      for (const queue of [null, 60_000])
        for (const meanwhile of [null, 20_000, 80_000])
          for (const review of [null, 2_000, 30_000, 61_000, 90_000, 150_000])
            for (const now2 of [NOW, 70_000, 121_000]) {
              cells++;
              const { standing, alarm } = both({ pending, queue, meanwhile, review, now2 });
              const cell = JSON.stringify({ pending, queue, meanwhile, review, now2 });
              if (standing.live && standing.alarm !== null) {
                expect(alarm, cell).not.toBeNull();
                expect(alarm ?? 0, cell).toBeLessThanOrEqual(standing.alarm);
              }
              // A review's time is never lost to an alarm that is not live.
              if (review !== null && !standing.live) expect(alarm, cell).not.toBeNull();
            }
    expect(cells).toBe(324);
  });
});
