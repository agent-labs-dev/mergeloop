// The slots' object as its Durable Object runs it: the logic over its SQLite rows, with its alarm
// kept on the next time it has anything to do, and the runners reached through their namespace.
// Here node's in-memory SQLite, a fake alarm, a fake runner and the test clock.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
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
  const alarm: SlotsObject.Alarm & { at: number | null; writes: number; past: Array<string> } = {
    at: null,
    writes: 0,
    /** Every write of a time already past, with the time it was written. */
    past: [],
    get: Effect.sync(() => alarm.at),
    set: (at: number) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.sync(() => {
          if (at < now) alarm.past.push(`${at} at ${now}`);
          alarm.at = at;
          alarm.writes++;
        }),
      ),
    delete: Effect.sync(() => {
      alarm.at = null;
      alarm.writes++;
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
const wanted = (rows: SlotsObject.Storage) =>
  Effect.gen(function* () {
    return SlotsObject.nextAlarm(
      yield* rows.all,
      yield* rows.seen,
      yield* rows.lastRound,
      yield* rows.fences,
    );
  });

/** Storage in memory with the object's record of its rounds. */
const withRounds = (rows: JobSlots.Storage): SlotsObject.Storage => {
  let last: number | null = null;
  return {
    ...rows,
    lastRound: Effect.sync(() => last),
    roundBegan: (at) =>
      Effect.sync(() => {
        last = at;
      }),
  };
};

describe("nextAlarm", () => {
  const l = (key: string, acceptedAt: number) => Slots.leaseOf(req(key, acceptedAt));
  const a = l("a", 0);
  const b = l("b", 5 * MIN);

  it("is the earliest thing due: a lease's expiry, or when an attempt seen may be forgotten", () => {
    expect(SlotsObject.nextAlarm(new Map(), new Map(), null, new Map())).toBeNull();
    const seenA = new Map([["a", { attempt: 1, released: false, at: 0 }]]);
    expect(
      SlotsObject.nextAlarm(
        new Map([
          ["a", a],
          ["b", b],
        ]),
        seenA,
        null,
        new Map(),
      ),
    ).toBe(a.expiresAt);
    const seenGone = new Map([["a", { attempt: 1, released: true, at: 3 }]]);
    expect(SlotsObject.nextAlarm(new Map([["b", b]]), seenGone, null, new Map())).toBe(
      3 + Slots.SEEN_FOR_MS,
    );
  });

  it("is what was due at the last round RETRY_MS after it, and what came due since at its own time", () => {
    const leases = new Map([
      ["a", a],
      ["b", b],
    ]);
    // A round after a's expiry asked about it; b came due since.
    expect(SlotsObject.nextAlarm(leases, new Map(), a.expiresAt, new Map())).toBe(b.expiresAt);
    expect(SlotsObject.nextAlarm(new Map([["a", a]]), new Map(), a.expiresAt, new Map())).toBe(
      a.expiresAt + SlotsObject.RETRY_MS,
    );
    // A round before a was due: a is due at its own time, though that time has passed.
    expect(SlotsObject.nextAlarm(new Map([["a", a]]), new Map(), a.expiresAt - 1, new Map())).toBe(
      a.expiresAt,
    );
    const forget = new Map([["k", { attempt: 1, released: true, at: 0 }]]);
    expect(SlotsObject.nextAlarm(new Map(), forget, Slots.SEEN_FOR_MS, new Map())).toBe(
      Slots.SEEN_FOR_MS + SlotsObject.RETRY_MS,
    );
    // A fence is lifted at its own time, which is the first instant its acquires are closed.
    const fences = new Map([["k", { attempt: 1, until: Slots.closesAt(0) }]]);
    expect(SlotsObject.nextAlarm(new Map(), new Map(), null, fences)).toBe(Slots.closesAt(0));
    expect(Slots.acceptable(0, Slots.closesAt(0) - 1)).toBe(true);
    expect(Slots.lifted(fences, Slots.closesAt(0) - 1)).toEqual([]);
    expect(Slots.acceptable(0, Slots.closesAt(0))).toBe(false);
    expect(Slots.lifted(fences, Slots.closesAt(0))).toEqual(["k"]);
  });
});

describe("the slots' object", () => {
  it.effect("keeps a due alarm where it is through unrelated calls", () =>
    Effect.gen(function* () {
      const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
      const alarm = fakeAlarm();
      const slots = yield* SlotsObject.serve(rows, fakeRunner().runner, alarm);
      yield* slots.acquire(req("due", 0));
      const due = Slots.leaseOf(req("due", 0)).expiresAt;
      expect(alarm.at).toBe(due);
      yield* TestClock.setTime(due + 1);
      yield* slots.acquire(req("other", due + 1));
      yield* slots.release("other", 1);
      expect(alarm.at).toBe(due);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("commits a call and its alarm together, or neither", () =>
    Effect.gen(function* () {
      const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
      const alarm = fakeAlarm();
      let broken = false;
      const slots = yield* SlotsObject.serve(rows, fakeRunner().runner, {
        get: alarm.get,
        set: (at) => (broken ? Effect.die("the alarm is down") : alarm.set(at)),
        delete: broken ? Effect.die("the alarm is down") : alarm.delete,
      });
      broken = true;
      // The alarm cannot be set: the lease it would wake for is not taken either.
      expect((yield* Effect.exit(slots.acquire(req("k", 0))))._tag).toBe("Failure");
      expect((yield* rows.all).has("k")).toBe(false);
      broken = false;
      const got = yield* Effect.exit(slots.acquire(req("k", 0)));
      expect(got._tag === "Success" && got.value._tag).toBe("Acquired");
      expect(yield* alarm.get).not.toBeNull();
    }).pipe(Effect.provide(Db)),
  );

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
      // Released at MIN, which is still the last instant a's acquire, stamped 0, is acceptable:
      // a's key is fenced until it closes, and the alarm is set to lift it then.
      yield* slots.release("a", 1);
      expect(yield* rows.fences).toEqual(
        new Map([["a", { attempt: 1, until: Slots.closesAt(0) }]]),
      );
      expect(alarm.at).toBe(Slots.closesAt(0));
      // b's acquire, stamped MIN, closes later.
      yield* slots.release("b", 1);
      expect((yield* rows.fences).get("b")).toEqual({ attempt: 1, until: Slots.closesAt(MIN) });
      expect(alarm.at).toBe(Slots.closesAt(0));
      for (const [at, left] of [
        [Slots.closesAt(0), ["b"]],
        [Slots.closesAt(MIN), []],
      ] as const) {
        // A moment before its fence closes, the alarm lifts nothing; at it, the fence is gone.
        yield* TestClock.setTime(at - 1);
        yield* slots.reconcile;
        expect((yield* rows.fences).size).toBe(left.length + 1);
        yield* TestClock.setTime(at);
        yield* slots.alarm;
        expect([...(yield* rows.fences).keys()]).toEqual(left);
      }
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
      const rows = withRounds(JobSlots.memoryStorage());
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
        get: alarm.get,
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
          // After any step, time alone included, the alarm is what the rows need; or, when that
          // is already past, an alarm due now, never one written in the past.
          const want = yield* wanted(rows);
          const after = yield* Clock.currentTimeMillis;
          const right =
            want === null || want > after
              ? alarm.at === want
              : alarm.at !== null && alarm.at <= after;
          if (!right || alarm.past.length > 0)
            throw new Error(
              `seed ${seed} step ${step} ${op}: alarm ${alarm.at}, wanted ${want}, now ${after}, past ${alarm.past}`,
            );
        }
        expect(rebuilds).toBeGreaterThan(0);
      }
    }).pipe(Effect.provide(Db)),
  );
});

describe("the slots' object under traffic", () => {
  it.effect("asks about a due lease at its time, whatever calls come between", () =>
    Effect.gen(function* () {
      const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
      const alarm = fakeAlarm();
      const fake = fakeRunner();
      fake.state.answer = "running";
      const slots = yield* SlotsObject.serve(rows, fake.runner, alarm);
      yield* slots.acquire(req("held", 0));
      const due = Slots.leaseOf(req("held", 0)).expiresAt;
      // An acquire and a release every nine minutes, from just before the lease is due.
      for (let t = due - MIN, n = 0; t < due + 6 * SlotsObject.RETRY_MS; t += 9 * MIN, n++) {
        yield* TestClock.setTime(t);
        // The platform runs the alarm once its time has come.
        if (alarm.at !== null && alarm.at <= t) yield* slots.alarm;
        yield* slots.acquire(req(`other${n}`, t));
        yield* slots.release(`other${n}`, 1);
      }
      // Asked once it came due, and again about each RETRY_MS after it, as the traffic allows:
      // never pushed back by it.
      expect(fake.state.asked.filter((a) => a === "held#1").length).toBeGreaterThanOrEqual(3);
    }).pipe(Effect.provide(Db)),
  );

  it.effect(
    "under any stream of calls, asks about every due lease within RETRY_MS of its time or its last asking",
    () =>
      Effect.gen(function* () {
        for (let seed = 1; seed <= 30; seed++) {
          // A database of its own for each seed.
          yield* Effect.gen(function* () {
            let s = seed;
            const next = () => {
              s = (s * 48_271) % 2_147_483_647;
              return s / 2_147_483_647;
            };
            const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(next() * xs.length)] as T;
            const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
            const alarm = fakeAlarm();
            const asked = new Map<string, number>();
            let answer: "stopped" | "running" = "running";
            const reply = (lease: JobSlots.LeaseId) =>
              Effect.gen(function* () {
                asked.set(`${lease.key}#${lease.attempt}`, yield* Clock.currentTimeMillis);
                return answer;
              });
            const runner: JobSlots.Runner = {
              confirm: reply,
              reconcile: reply,
              destroy: () => Effect.void,
            };
            let slots = yield* SlotsObject.serve(rows, runner, alarm);
            const attempts = new Map<string, number>();
            for (let step = 0; step < 80; step++) {
              const now = yield* Clock.currentTimeMillis;
              // The platform runs the alarm once its time has come; the round may itself come due.
              for (let k = 0; k < 3 && alarm.at !== null && alarm.at <= now; k++)
                yield* slots.alarm;
              const at = `seed ${seed}, step ${step}`;
              for (const lease of (yield* rows.all).values()) {
                if (lease.expiresAt > now) continue;
                const last = asked.get(`${lease.key}#${lease.attempt}`);
                expect(last, `${at}: ${lease.key} never asked`).toBeDefined();
                expect(now - (last as number), `${at}: ${lease.key} last asked`).toBeLessThan(
                  SlotsObject.RETRY_MS,
                );
              }
              expect(alarm.at === null || alarm.at > now, `${at}: alarm due and not run`).toBe(
                true,
              );
              const key = pick(["a", "b", "c", "d"]);
              answer = pick(["stopped", "running", "running"]);
              const op = pick(["acquire", "acquire", "release", "time", "time", "rebuild"]);
              if (op === "acquire") {
                const attempt = (attempts.get(key) ?? 0) + 1;
                attempts.set(key, attempt);
                yield* slots.acquire(req(key, now, attempt));
              } else if (op === "release") yield* slots.release(key, attempts.get(key) ?? 1);
              else if (op === "time") yield* TestClock.adjust(pick([1, 4, 9, 30, 120]) * MIN);
              else slots = yield* SlotsObject.serve(rows, runner, alarm);
            }
          }).pipe(Effect.provide(Db));
        }
      }),
    120_000,
  );

  it.effect("counts a lease that came due while a round ran as not yet asked", () =>
    Effect.gen(function* () {
      const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
      const alarm = fakeAlarm();
      const slow = yield* Deferred.make<void>();
      const runner: JobSlots.Runner = {
        confirm: () => Effect.succeed("running"),
        reconcile: () => Effect.as(Deferred.await(slow), "running" as const),
        destroy: () => Effect.void,
      };
      const slots = yield* SlotsObject.serve(rows, runner, alarm);
      yield* slots.acquire(req("first", 0));
      yield* TestClock.setTime(30_000);
      yield* slots.acquire(req("second", 30_000));
      const first = Slots.leaseOf(req("first", 0)).expiresAt;
      const second = Slots.leaseOf(req("second", 30_000)).expiresAt;
      yield* TestClock.setTime(first);
      const round = yield* Effect.forkChild(slots.alarm);
      for (let i = 0; i < 40; i++) yield* Effect.yieldNow;
      // The round asks about the first; the second comes due while it waits.
      yield* TestClock.setTime(second + 1);
      yield* Deferred.succeed(slow, undefined);
      yield* Fiber.join(round);
      expect(alarm.at).toBe(second);
    }).pipe(Effect.provide(Db)),
  );

  it.effect(
    "runs one round at a time: a round fired during another waits, and asks only what is due",
    () =>
      Effect.gen(function* () {
        const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
        const alarm = fakeAlarm();
        const slow = yield* Deferred.make<void>();
        const asked: Array<string> = [];
        const runner: JobSlots.Runner = {
          confirm: () => Effect.succeed("running"),
          reconcile: (l) =>
            Effect.andThen(
              Effect.sync(() => asked.push(l.key)),
              l.key === "a"
                ? Effect.as(Deferred.await(slow), "running" as const)
                : Effect.succeed("running" as const),
            ),
          destroy: () => Effect.void,
        };
        const slots = yield* SlotsObject.serve(rows, runner, alarm);
        yield* slots.acquire(req("a", 0));
        yield* TestClock.setTime(10_000);
        yield* slots.acquire(req("b", 10_000));
        const a = Slots.leaseOf(req("a", 0)).expiresAt;
        const b = Slots.leaseOf(req("b", 10_000)).expiresAt;
        // The alarm's round stalls on a; the cron's comes once b is due too.
        yield* TestClock.setTime(a);
        const first = yield* Effect.forkChild(slots.alarm);
        for (let i = 0; i < 40; i++) yield* Effect.yieldNow;
        yield* TestClock.setTime(b + 5_000);
        const second = yield* Effect.forkChild(slots.reconcile);
        for (let i = 0; i < 40; i++) yield* Effect.yieldNow;
        expect(asked).toEqual(["a"]);
        yield* Deferred.succeed(slow, undefined);
        yield* Fiber.join(first);
        yield* Fiber.join(second);
        // The second asked what came due, not a again: a was kept until RETRY_MS after its round.
        expect(asked).toEqual(["a", "b"]);
        expect(yield* rows.lastRound).toBe(b + 5_000);
        expect((yield* rows.all).get("a")).toMatchObject({
          failures: 1,
          expiresAt: a + SlotsObject.RETRY_MS,
        });
        expect(alarm.past).toEqual([]);
        expect(alarm.at).toBe(a + SlotsObject.RETRY_MS);
      }).pipe(Effect.provide(Db)),
  );

  it.effect("keeps its record of the last round from moving back", () =>
    Effect.gen(function* () {
      const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
      yield* rows.roundBegan(2_000);
      yield* rows.roundBegan(1_000);
      expect(yield* rows.lastRound).toBe(2_000);
      yield* rows.roundBegan(3_000);
      expect(yield* rows.lastRound).toBe(3_000);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("a call during a slow round sets no alarm in the past", () =>
    Effect.gen(function* () {
      const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
      const alarm = fakeAlarm();
      const slow = yield* Deferred.make<void>();
      const runner: JobSlots.Runner = {
        confirm: () => Effect.succeed("running"),
        reconcile: () => Effect.as(Deferred.await(slow), "running" as const),
        destroy: () => Effect.void,
      };
      const slots = yield* SlotsObject.serve(rows, runner, alarm);
      yield* slots.acquire(req("a", 0));
      const due = Slots.leaseOf(req("a", 0)).expiresAt;
      yield* TestClock.setTime(due);
      const round = yield* Effect.forkChild(slots.alarm);
      for (let i = 0; i < 40; i++) yield* Effect.yieldNow;
      yield* TestClock.setTime(due + 1_000);
      yield* slots.acquire(req("other", due + 1_000));
      expect(alarm.past).toEqual([]);
      expect(alarm.at).toBe(due + SlotsObject.RETRY_MS);
      yield* Deferred.succeed(slow, undefined);
      yield* Fiber.join(round);
      expect(alarm.past).toEqual([]);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("counts a lease's failures once a round, however often its alarm fires", () =>
    Effect.gen(function* () {
      const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
      const alarm = fakeAlarm();
      let destroyed = 0;
      const runner: JobSlots.Runner = {
        confirm: () => Effect.succeed("running"),
        reconcile: () => Effect.fail("down"),
        destroy: () =>
          Effect.sync(() => {
            destroyed++;
          }),
      };
      const slots = yield* SlotsObject.serve(rows, runner, alarm);
      yield* slots.acquire(req("a", 0));
      const due = Slots.leaseOf(req("a", 0)).expiresAt;
      yield* TestClock.setTime(due);
      // Fired again and again, at once and one after another.
      yield* Effect.all([slots.alarm, slots.alarm, slots.reconcile], { concurrency: "unbounded" });
      yield* slots.alarm;
      yield* slots.reconcile;
      expect((yield* rows.all).get("a")?.failures).toBe(1);
      expect(destroyed).toBe(0);
      // Each RETRY_MS on, once more.
      yield* TestClock.setTime(due + SlotsObject.RETRY_MS);
      yield* slots.alarm;
      yield* slots.alarm;
      expect((yield* rows.all).get("a")?.failures).toBe(2);
      expect(destroyed).toBe(0);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("writes no alarm for a call that changed nothing", () =>
    Effect.gen(function* () {
      const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
      const alarm = fakeAlarm();
      const slots = yield* SlotsObject.serve(rows, fakeRunner().runner, alarm);
      yield* slots.acquire(req("a", 0));
      const writes = alarm.writes;
      expect((yield* slots.acquire(req("a", 0)))._tag).toBe("Held");
      expect(yield* slots.release("a", 9)).toBe(false);
      expect(alarm.writes).toBe(writes);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("deletes no alarm that is not set", () =>
    Effect.gen(function* () {
      const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
      const alarm = fakeAlarm();
      const slots = yield* SlotsObject.serve(rows, fakeRunner().runner, alarm);
      yield* slots.reconcile;
      expect(alarm.writes).toBe(0);
    }).pipe(Effect.provide(Db)),
  );

  it.effect("the cron's round sets the alarm as the object's own does", () =>
    Effect.gen(function* () {
      const rows = yield* Effect.andThen(SlotRows.migrate, SlotRows.storage);
      const alarm = fakeAlarm();
      const fake = fakeRunner();
      fake.state.answer = "running";
      const slots = yield* SlotsObject.serve(rows, fake.runner, alarm);
      yield* slots.acquire(req("a", 0));
      const due = Slots.leaseOf(req("a", 0)).expiresAt;
      yield* TestClock.setTime(due);
      expect((yield* slots.reconcile).kept).toEqual(["a"]);
      expect(alarm.at).toBe(due + SlotsObject.RETRY_MS);
      expect(yield* rows.lastRound).toBe(due);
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

describe("one time per transaction", () => {
  it.effect("every read of the clock in one of the slots' transactions sees one time", () =>
    Effect.gen(function* () {
      // A clock a millisecond on at every read: a transaction that read it twice would see two.
      const clock = yield* Clock.Clock;
      let t = 1_000_000;
      const stepping: Clock.Clock = {
        ...clock,
        currentTimeMillisUnsafe: () => t++,
        currentTimeMillis: Effect.sync(() => t++),
      };
      const rows = withRounds(JobSlots.memoryStorage());
      let reads: Set<number> | undefined;
      const seen: Array<ReadonlyArray<number>> = [];
      const read = Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Effect.sync(() => void reads?.add(now)),
      );
      const traced: SlotsObject.Storage = {
        ...rows,
        all: Effect.andThen(read, rows.all),
        seen: Effect.andThen(read, rows.seen),
        lastRound: Effect.andThen(read, rows.lastRound),
        put: (lease) => Effect.andThen(read, rows.put(lease)),
        see: (key, x) => Effect.andThen(read, rows.see(key, x)),
        roundBegan: (at) => Effect.andThen(read, rows.roundBegan(at)),
        transaction: (effect) =>
          rows.transaction(
            Effect.suspend(() => {
              reads = new Set();
              return Effect.ensuring(
                effect,
                Effect.sync(() => {
                  if (reads !== undefined) seen.push([...reads]);
                  reads = undefined;
                }),
              );
            }),
          ),
      };
      const alarm = fakeAlarm();
      const fake = fakeRunner();
      yield* Effect.provideService(
        Effect.gen(function* () {
          const slots = yield* SlotsObject.serve(traced, fake.runner, alarm);
          yield* slots.acquire(req("a", t));
          yield* slots.acquire(req("b", t, 2));
          yield* slots.release("a", 1);
          yield* slots.reconcile;
          yield* slots.alarm;
        }),
        Clock.Clock,
        stepping,
      );
      expect(seen.length).toBeGreaterThan(4);
      for (const times of seen) expect(times.length, JSON.stringify(times)).toBeLessThanOrEqual(1);
    }),
  );
});
