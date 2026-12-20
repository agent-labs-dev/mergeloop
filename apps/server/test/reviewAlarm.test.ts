// The review's wake as a repository's alarm runs it (`ReviewAlarm.ts`): when it runs, what it
// comes to however it ends, and the alarm and failure count it asks for.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { ALARM_FLOOR_MS, type Ran, RETRY_FIRST_MS, RETRY_MAX_MS } from "../src/Hosted.ts";
import {
  decodeReviewFailing,
  REVIEW_WALL_MS,
  type ReviewFailing,
  ReviewWake,
  reviewAlarmAfter,
  runReviewWake,
} from "../src/ReviewAlarm.ts";

const RAN: Ran = { kind: "ran", steps: [], next: Option.none() };
const given = (wake: (repoId: number) => Effect.Effect<Option.Option<number>, unknown>) =>
  Effect.provideService(ReviewWake, { wake: Option.some(wake) });
const repo = (id: number) => Effect.succeed(Option.some(id));

describe("a review wake in an alarm", () => {
  it.effect("is off by default, and runs no read of the repository", () =>
    Effect.gen(function* () {
      let read = 0;
      const woke = yield* runReviewWake(
        RAN,
        Effect.sync(() => {
          read++;
          return Option.some(42);
        }),
      );
      expect(woke).toEqual({ kind: "off" });
      expect(read).toBe(0);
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
      expect(woke).toEqual({ kind: "woke", next: Option.some(7_000) });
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
      )(runReviewWake(RAN, Effect.succeed(Option.none())));
      expect(r).toEqual({ kind: "woke", next: Option.none() });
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
        runReviewWake(RAN, Effect.fail(new Error("no meta"))),
      );
      expect(unread.kind).toBe("failed");
    }),
  );

  it.effect("answers failed when it runs past its time, and not before", () =>
    Effect.gen(function* () {
      const slow = given(() => Effect.as(Effect.sleep(REVIEW_WALL_MS - 1), Option.some(1)));
      const inTime = yield* Effect.forkChild(slow(runReviewWake(RAN, repo(42))));
      yield* TestClock.adjust(REVIEW_WALL_MS - 1);
      expect(yield* Fiber.join(inTime)).toEqual({ kind: "woke", next: Option.some(1) });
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

  it("woke: its time, floored, and its failures gone", () => {
    const woke = (next: Option.Option<number>) =>
      reviewAlarmAfter(NOW, { kind: "woke", next }, was(2));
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
