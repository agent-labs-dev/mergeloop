import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import * as O from "../src/RunnerObject.ts";
import type * as R from "../src/runner.ts";

describe("the runner's drain with a slow failing port", () => {
  it.effect("runs cleanup behind a failed command even when its call outlasts the retry", () =>
    Effect.gen(function* () {
      const s = {
        job: undefined as R.Job | undefined,
        owed: [
          { id: 1, command: { _tag: "Revoke", attempt: 1 }, at: 0, tries: 6 },
          { id: 2, command: { _tag: "ReleaseLease", attempt: 1 }, at: 0, tries: 0 },
        ] as Array<O.Owed>,
        alarm: null as number | null,
        last: 1,
      };
      const lock = Semaphore.makeUnsafe(1);
      const storage: O.Storage = {
        job: Effect.sync(() => s.job),
        putJob: (job) =>
          Effect.sync(() => {
            s.job = job;
          }),
        owed: Effect.sync(() => [...s.owed]),
        owe: (commands, at) =>
          Effect.sync(() => {
            for (const command of commands)
              s.owed.push({ id: 10 + s.owed.length, command, at, tries: 0 });
          }),
        retry: (id, at) =>
          Effect.sync(() => {
            s.owed = s.owed.map((o) => (o.id === id ? { ...o, at, tries: o.tries + 1 } : o));
          }),
        strike: (id) =>
          Effect.sync(() => {
            s.owed = s.owed.filter((o) => o.id !== id);
          }),
        lastAttempt: Effect.sync(() => s.last),
        setLastAttempt: (last) =>
          Effect.sync(() => {
            s.last = last;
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
      const ran: Array<O.Action["_tag"]> = [];
      let recovered = false;
      // Each call is bounded, but takes longer than the maximum retry interval.
      const callMs = O.retryAfter(6) + 1;
      const world: O.World = {
        run: (c) =>
          Effect.gen(function* () {
            ran.push(c._tag);
            if (c._tag === "Revoke" && !recovered) {
              yield* Effect.sleep(callMs);
              return yield* Effect.fail("revoke endpoint unavailable");
            }
            return undefined;
          }),
      };
      const obj = yield* O.serve(storage, alarm, world);
      s.alarm = null;
      const drain = yield* Effect.forkChild(obj.alarm);
      for (let i = 0; i < 3; i++) {
        yield* TestClock.adjust(callMs);
        // Alarm wakeups while the drain runs cannot rescue the row behind Revoke.
        s.alarm = null;
        yield* obj.alarm;
      }
      const beforeRecovery = [...ran];
      // Let the uninterruptible drain end before making the assertion.
      recovered = true;
      yield* TestClock.adjust(callMs);
      yield* Fiber.join(drain);
      expect(beforeRecovery).toContain("ReleaseLease");
    }),
  );
});
