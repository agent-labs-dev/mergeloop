// The slots' object as its Durable Object runs it: the logic over its SQLite rows, with its alarm
// kept on the next time it has anything to do, and the runners reached through their namespace.
// Here node's in-memory SQLite, a fake alarm, a fake runner and the test clock.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as JobSlots from "../src/JobSlots.ts";
import * as SlotRows from "../src/SlotRows.ts";
import * as SlotsObject from "../src/SlotsObject.ts";
import * as Slots from "../src/slots.ts";

const Db = SqliteClient.layer({ filename: ":memory:" });
const MIN = 60_000;

const fakeAlarm = () => {
  const alarm: SlotsObject.Alarm & { at: number | null } = {
    at: null,
    set: (at: number) =>
      Effect.sync(() => {
        alarm.at = at;
      }),
    delete: Effect.sync(() => {
      alarm.at = null;
    }),
  };
  return alarm;
};

type Answer = "stopped" | "running" | "hangs";

const fakeRunner = () => {
  const r = { answer: "stopped" as Answer, asked: [] as Array<string> };
  const reply = (lease: JobSlots.LeaseId) =>
    Effect.suspend(() => {
      r.asked.push(`${lease.key}#${lease.attempt}`);
      return r.answer === "hangs" ? Effect.never : Effect.succeed(r.answer);
    });
  const runner: JobSlots.Runner = { confirm: reply, reconcile: reply, destroy: () => Effect.void };
  return { ...r, runner, state: r };
};

const req = (key: string, acceptedAt: number, attempt = 1) => ({
  key,
  installationId: 7,
  attempt,
  acceptedAt,
});

/** What the alarm should be, from what storage holds now. */
const wanted = (rows: JobSlots.Storage) =>
  Effect.gen(function* () {
    return SlotsObject.nextAlarm(yield* rows.all, yield* rows.seen, yield* Clock.currentTimeMillis);
  });

describe("nextAlarm", () => {
  const l = (key: string, acceptedAt: number) => Slots.leaseOf(req(key, acceptedAt));

  it("is the next lease's expiry, or when an attempt seen may be forgotten; none for nothing", () => {
    expect(SlotsObject.nextAlarm(new Map(), new Map(), 0)).toBeNull();
    const a = l("a", 0);
    const b = l("b", 5 * MIN);
    expect(
      SlotsObject.nextAlarm(
        new Map([
          ["a", a],
          ["b", b],
        ]),
        new Map([["a", { attempt: 1, released: false, at: 0 }]]),
        0,
      ),
    ).toBe(a.expiresAt);
    expect(
      SlotsObject.nextAlarm(
        new Map([["b", b]]),
        new Map([["a", { attempt: 1, released: true, at: 3 }]]),
        0,
      ),
    ).toBe(3 + Slots.SEEN_FOR_MS);
  });

  it("asks again RETRY_MS on for anything already due", () => {
    const a = l("a", 0);
    expect(SlotsObject.nextAlarm(new Map([["a", a]]), new Map(), a.expiresAt)).toBe(
      a.expiresAt + SlotsObject.RETRY_MS,
    );
    expect(
      SlotsObject.nextAlarm(
        new Map(),
        new Map([["k", { attempt: 1, released: true, at: 0 }]]),
        Slots.SEEN_FOR_MS,
      ),
    ).toBe(Slots.SEEN_FOR_MS + SlotsObject.RETRY_MS);
  });
});

describe("the slots' object", () => {
  it.effect("built over rows it left, sets its alarm from them", () =>
    Effect.gen(function* () {
      const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
      yield* rows.put(Slots.leaseOf(req("a", 0)));
      const alarm = fakeAlarm();
      yield* SlotsObject.serve(rows, fakeRunner().runner, alarm);
      expect(alarm.at).toBe(Slots.leaseOf(req("a", 0)).expiresAt);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("keeps its alarm on the next thing to do through acquire, release and alarm", () =>
    Effect.gen(function* () {
      const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
      const alarm = fakeAlarm();
      const fake = fakeRunner();
      const slots = yield* SlotsObject.serve(rows, fake.runner, alarm);
      expect(alarm.at).toBeNull();
      yield* slots.acquire(req("a", 0));
      expect(alarm.at).toBe(Slots.leaseOf(req("a", 0)).expiresAt);
      yield* TestClock.setTime(MIN);
      yield* slots.acquire(req("b", MIN));
      expect(alarm.at).toBe(Slots.leaseOf(req("a", 0)).expiresAt);
      // Released at MIN: its attempt may be forgotten SEEN_FOR on, before b's expiry.
      yield* slots.release("a", 1);
      expect(alarm.at).toBe(MIN + Slots.SEEN_FOR_MS);
      yield* slots.release("b", 1);
      expect(alarm.at).toBe(MIN + Slots.SEEN_FOR_MS);
      yield* TestClock.setTime(MIN + Slots.SEEN_FOR_MS);
      yield* slots.alarm;
      expect((yield* rows.seen).size).toBe(0);
      expect(alarm.at).toBeNull();
    }).pipe(Effect.provide(Db)),
  );

  it.effect("its alarm reconciles, and asks again RETRY_MS on about a lease it kept", () =>
    Effect.gen(function* () {
      const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
      const alarm = fakeAlarm();
      const fake = fakeRunner();
      const slots = yield* SlotsObject.serve(rows, fake.runner, alarm);
      yield* slots.acquire(req("a", 0));
      const due = Slots.leaseOf(req("a", 0)).expiresAt;
      yield* TestClock.setTime(due);
      fake.state.answer = "running";
      expect((yield* slots.alarm).kept).toEqual(["a"]);
      expect(fake.state.asked).toEqual(["a#1"]);
      expect(alarm.at).toBe(due + SlotsObject.RETRY_MS);
      yield* TestClock.setTime(due + SlotsObject.RETRY_MS);
      fake.state.answer = "stopped";
      expect((yield* slots.alarm).released).toEqual(["a"]);
      expect(alarm.at).toBe(due + SlotsObject.RETRY_MS + Slots.SEEN_FOR_MS);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("calls at once leave the alarm on what the rows need, not on what one call read", () =>
    Effect.gen(function* () {
      // Storage that yields between its reads and writes, as the object's interleaved calls do.
      const rows = JobSlots.memoryStorage();
      const alarm = fakeAlarm();
      // And whose alarm writes take uneven time, as storage calls do.
      let writes = 0;
      const slow = (write: Effect.Effect<void>) =>
        Effect.gen(function* () {
          const wait = ((writes++ * 7) % 5) * 10;
          for (let i = 0; i < wait; i++) yield* Effect.yieldNow;
          yield* write;
        });
      const slots = yield* SlotsObject.serve(rows, fakeRunner().runner, {
        set: (at) => slow(alarm.set(at)),
        delete: slow(alarm.delete),
      });
      // Each round's leases expire before the last round's, and a later call's lease before an
      // earlier one's: an alarm set from a read that missed a lease is too late.
      for (let round = 0; round < 6; round++) {
        yield* TestClock.adjust(MIN);
        const now = yield* Clock.currentTimeMillis;
        const calls = Array.from({ length: 8 }, (_, i) =>
          Effect.asVoid(
            slots.acquire({
              key: `r${round}k${i}`,
              installationId: i,
              attempt: 1,
              acceptedAt: now - round * 9_000 - i * 1_000,
            }),
          ),
        );
        yield* Effect.all(calls, { concurrency: "unbounded" });
        expect(alarm.at, `round ${round}`).toBe(yield* wanted(rows));
      }
    }),
  );

  it.effect("rebuilt at any point, even mid-call, its alarm comes back to what its rows need", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 30; seed++) {
        let s = seed;
        const next = () => {
          s = (s * 1_103_515_245 + 12_345) % 2 ** 31;
          return s / 2 ** 31;
        };
        const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(next() * xs.length)] as T;
        const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
        const alarm = fakeAlarm();
        const fake = fakeRunner();
        let slots = yield* SlotsObject.serve(rows, fake.runner, alarm);
        const attempts = new Map<string, number>();
        let rebuilds = 0;
        for (let step = 0; step < 40; step++) {
          const now = yield* Clock.currentTimeMillis;
          const key = pick(["a", "b", "c"]);
          fake.state.answer = pick(["stopped", "running", "hangs"] as const);
          const op = pick(["acquire", "acquire", "release", "time", "alarm", "rebuild"]);
          const call =
            op === "acquire"
              ? Effect.asVoid(
                  slots.acquire(
                    req(key, now, (attempts.get(key) ?? 0) + (pick([true, false]) ? 1 : 0)),
                  ),
                )
              : op === "release"
                ? Effect.asVoid(slots.release(key, attempts.get(key) ?? 1))
                : op === "alarm"
                  ? Effect.asVoid(slots.alarm)
                  : op === "time"
                    ? TestClock.adjust(pick([1, 10, 30, 100]) * MIN)
                    : Effect.void;
          if (op === "acquire") attempts.set(key, (attempts.get(key) ?? 0) + 1);
          const fiber = yield* Effect.forkChild(call);
          for (let i = 0; i < pick([0, 3, 40]); i++) yield* Effect.yieldNow;
          if (op === "rebuild" || fiber.pollUnsafe() === undefined) {
            // A call still waiting (on a runner that hangs) is cut off by the rebuild, as an
            // evicted object's calls are.
            yield* Fiber.interrupt(fiber);
            slots = yield* SlotsObject.serve(rows, fake.runner, alarm);
            rebuilds++;
          } else {
            expect(Exit.isSuccess(yield* Fiber.await(fiber))).toBe(true);
          }
          // After a call, the alarm is what the rows need; after time alone, an alarm now past
          // fires at once, so it is never later than they need.
          const want = yield* wanted(rows);
          const right =
            op === "time"
              ? (alarm.at === null) === (want === null) && (alarm.at ?? 0) <= (want ?? 0)
              : alarm.at === want;
          if (!right)
            throw new Error(`seed ${seed} step ${step} ${op}: alarm ${alarm.at}, wanted ${want}`);
        }
        expect(rebuilds).toBeGreaterThan(0);
      }
    }).pipe(Effect.provide(Db)),
  );
});

describe("the runners, through their namespace", () => {
  const lease = { key: "job-1", attempt: 2, ceiling: 9 };

  it("asks the runner the lease's key names, about that lease", async () => {
    const names: Array<string> = [];
    const got: Array<unknown> = [];
    const runner = SlotsObject.runnersOf({
      getByName: (name) => {
        names.push(name);
        return {
          confirm: (l) =>
            Effect.sync(() => void got.push(["confirm", l])).pipe(Effect.as("stopped" as const)),
          reconcile: (l) =>
            Effect.sync(() => void got.push(["reconcile", l])).pipe(Effect.as("running" as const)),
          destroy: (l) => Effect.sync(() => void got.push(["destroy", l])),
        };
      },
    });
    expect(await Effect.runPromise(runner.confirm(lease))).toBe("stopped");
    expect(await Effect.runPromise(runner.reconcile(lease))).toBe("running");
    await Effect.runPromise(runner.destroy(lease));
    expect(names).toEqual(["job-1", "job-1", "job-1"]);
    expect(got).toEqual([
      ["confirm", lease],
      ["reconcile", lease],
      ["destroy", lease],
    ]);
  });

  it("fails the call, as a failure and not a defect, when no runner can be reached", async () => {
    const runner = SlotsObject.runnersOf({
      getByName: () => {
        throw new Error("no stub");
      },
    });
    for (const call of [runner.confirm(lease), runner.reconcile(lease), runner.destroy(lease)]) {
      const exit = await Effect.runPromiseExit(call);
      expect(Exit.isFailure(exit) && Cause.hasFails(exit.cause) && !Cause.hasDies(exit.cause)).toBe(
        true,
      );
    }
  });
});
