// The job slots' object, as its logic runs over its storage, a runner and a clock: here an
// in-memory storage that survives a rebuild, a fake runner whose answers the test chooses, and
// the test clock.
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as JobSlots from "../src/JobSlots.ts";
import * as Slots from "../src/slots.ts";

const MIN = 60_000;
const DUE = Slots.JOB_CEILING_MS + Slots.GRACE_MS;

/** How the fake runner answers a reconcile call: the test settles each one, or leaves it. */
type Reply = "stopped" | "running" | "throws" | "hangs";

interface Call {
  readonly key: string;
  readonly ceiling: number;
  readonly askedAt: number;
  readonly reply: Deferred.Deferred<"stopped" | "running", string>;
}

const fakeRunner = () => {
  const calls: Array<Call> = [];
  const destroyed: Array<string> = [];
  const destroyFails = new Set<string>();
  const runner: JobSlots.Runner = {
    reconcile: (key, ceiling) =>
      Effect.gen(function* () {
        const reply = yield* Deferred.make<"stopped" | "running", string>();
        calls.push({ key, ceiling, askedAt: yield* Clock.currentTimeMillis, reply });
        return yield* Deferred.await(reply);
      }),
    destroy: (key) =>
      destroyFails.has(key)
        ? Effect.fail("destroy failed")
        : Effect.sync(() => {
            destroyed.push(key);
          }),
  };
  const settle = (call: Call, reply: Reply) =>
    reply === "hangs"
      ? Effect.void
      : reply === "throws"
        ? Deferred.fail(call.reply, "threw").pipe(Effect.asVoid)
        : Deferred.succeed(call.reply, reply).pipe(Effect.asVoid);
  return { runner, calls, destroyed, destroyFails, settle };
};

/** Lets every fiber run until it waits on something. */
const settleDown = Effect.gen(function* () {
  for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
});

const setup = Effect.gen(function* () {
  const storage = JobSlots.memoryStorage();
  const fake = fakeRunner();
  const slots = yield* JobSlots.make(storage, fake.runner);
  return { storage, fake, slots };
});

const request = (key: string, installationId = 1, acceptedAt = 0) => ({
  key,
  installationId,
  acceptedAt,
});

describe("JobSlots", () => {
  it.effect("acquire and release go through storage, and survive a rebuild", () =>
    Effect.gen(function* () {
      const { storage, fake, slots } = yield* setup;
      expect((yield* slots.acquire(request("a")))._tag).toBe("Acquired");
      const rebuilt = yield* JobSlots.make(storage, fake.runner);
      expect((yield* rebuilt.acquire(request("a")))._tag).toBe("Held");
      yield* rebuilt.release("a");
      yield* rebuilt.release("a");
      expect(storage.snapshot().size).toBe(0);
    }),
  );

  it.effect("reconcile asks the runner about due leases only, and frees one it says stopped", () =>
    Effect.gen(function* () {
      const { storage, fake, slots } = yield* setup;
      yield* slots.acquire(request("old", 1, 0));
      yield* slots.acquire(request("new", 1, 30 * MIN));
      yield* TestClock.setTime(DUE);
      const fiber = yield* Effect.forkChild(slots.reconcile);
      yield* settleDown;
      expect(fake.calls.map((c) => [c.key, c.ceiling])).toEqual([["old", Slots.JOB_CEILING_MS]]);
      yield* fake.settle(fake.calls[0] as Call, "stopped");
      const report = yield* Fiber.join(fiber);
      expect(report).toEqual({ released: ["old"], kept: [], abandoned: [] });
      expect([...storage.snapshot().keys()]).toEqual(["new"]);
    }),
  );

  for (const reply of ["running", "throws", "hangs"] as const) {
    it.effect(
      `a runner that ${reply} has its lease freed and its container destroyed on the third round`,
      () =>
        Effect.gen(function* () {
          const { storage, fake, slots } = yield* setup;
          yield* slots.acquire(request("k"));
          yield* TestClock.setTime(DUE);
          for (let round = 1; round <= Slots.FAILURES_MAX; round++) {
            const fiber = yield* Effect.forkChild(slots.reconcile);
            yield* settleDown;
            yield* fake.settle(fake.calls.at(-1) as Call, reply);
            yield* settleDown;
            yield* TestClock.adjust(JobSlots.ANSWER_WITHIN_MS);
            const report = yield* Fiber.join(fiber);
            if (round < Slots.FAILURES_MAX) {
              expect(report.kept).toEqual(["k"]);
              expect(storage.snapshot().get("k")?.failures).toBe(round);
              expect(fake.destroyed).toEqual([]);
            } else {
              expect(report.abandoned).toEqual([{ key: "k", destroyed: true }]);
              expect(fake.destroyed).toEqual(["k"]);
              expect(storage.snapshot().size).toBe(0);
            }
          }
        }),
    );
  }

  it.effect("a broken runner's lease is freed even when destroying its container fails", () =>
    Effect.gen(function* () {
      const { storage, fake, slots } = yield* setup;
      yield* slots.acquire(request("k"));
      fake.destroyFails.add("k");
      yield* TestClock.setTime(DUE);
      let report: JobSlots.Report = { released: [], kept: [], abandoned: [] };
      for (let round = 1; round <= Slots.FAILURES_MAX; round++) {
        const fiber = yield* Effect.forkChild(slots.reconcile);
        yield* settleDown;
        yield* fake.settle(fake.calls.at(-1) as Call, "throws");
        report = yield* Fiber.join(fiber);
      }
      expect(report.abandoned).toEqual([{ key: "k", destroyed: false }]);
      expect(storage.snapshot().size).toBe(0);
    }),
  );

  it.effect("a late answer from an older round does not undo a newer round's count", () =>
    Effect.gen(function* () {
      const { storage, fake, slots } = yield* setup;
      yield* slots.acquire(request("k"));
      yield* TestClock.setTime(DUE);
      const late = yield* Effect.forkChild(slots.reconcile);
      yield* settleDown;
      for (let round = 1; round <= 2; round++) {
        const fiber = yield* Effect.forkChild(slots.reconcile);
        yield* settleDown;
        yield* fake.settle(fake.calls.at(-1) as Call, "running");
        yield* Fiber.join(fiber);
      }
      expect(storage.snapshot().get("k")?.failures).toBe(2);
      yield* fake.settle(fake.calls[0] as Call, "throws");
      expect((yield* Fiber.join(late)).kept).toEqual([]);
      expect(storage.snapshot().get("k")?.failures).toBe(2);
    }),
  );

  it.effect("a runner that never answers does not hold up the others", () =>
    Effect.gen(function* () {
      const { fake, slots } = yield* setup;
      yield* slots.acquire(request("a", 1, 0));
      yield* slots.acquire(request("b", 1, 1));
      yield* TestClock.setTime(DUE + 1);
      const fiber = yield* Effect.forkChild(slots.reconcile);
      yield* settleDown;
      expect(fake.calls.map((c) => c.key)).toEqual(["a", "b"]);
      yield* fake.settle(fake.calls[1] as Call, "stopped");
      yield* TestClock.adjust(JobSlots.ANSWER_WITHIN_MS);
      expect(yield* Fiber.join(fiber)).toEqual({ released: ["b"], kept: ["a"], abandoned: [] });
    }),
  );

  it.effect("an answer about a lease released and taken again meanwhile changes nothing", () =>
    Effect.gen(function* () {
      const { storage, fake, slots } = yield* setup;
      yield* slots.acquire(request("k", 1, 0));
      yield* TestClock.setTime(DUE);
      const fiber = yield* Effect.forkChild(slots.reconcile);
      yield* settleDown;
      yield* slots.release("k");
      yield* slots.acquire(request("k", 1, DUE));
      yield* fake.settle(fake.calls[0] as Call, "throws");
      const report = yield* Fiber.join(fiber);
      expect(report).toEqual({ released: [], kept: [], abandoned: [] });
      expect(storage.snapshot().get("k")).toEqual(Slots.leaseOf(request("k", 1, DUE)));
    }),
  );
});

// ---------------------------------------------------------------------------------------------
// The model test: seeded random interleavings of every operation, with the object rebuilt from
// its storage at any point, checked against a reference after every step.

/** A small seeded generator (mulberry32), so a failure names the seed that reproduces it. */
const random = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const KEYS = Array.from({ length: 16 }, (_, i) => `job${i}`);

describe("JobSlots over interleavings", () => {
  it.effect(
    "holds its bounds and frees a lease only by release, a stop, or a third failure",
    () =>
      Effect.gen(function* () {
        // Small limits, so the bounds are reached; every outcome below must be, too.
        const limits: Slots.Limits = { perInstallation: 3, total: 5 };
        const reached = new Map<string, number>();
        const saw = (what: string) => reached.set(what, (reached.get(what) ?? 0) + 1);
        for (let seed = 1; seed <= 120; seed++) {
          const next = random(seed);
          const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(next() * xs.length)] as T;
          const storage = JobSlots.memoryStorage();
          const fake = fakeRunner();
          let slots = yield* JobSlots.make(storage, fake.runner, limits);
          let reconciling: Array<Fiber.Fiber<JobSlots.Report, never>> = [];
          // A lease is its key and ceiling. What may free one: a release, or a stop answered for it.
          const id = (l: { key: string; ceiling: number }) => `${l.key}@${l.ceiling}`;
          const mayFree = new Set<string>();
          const steps: Array<string> = [];
          const fail = (why: string) => {
            throw new Error(`seed ${seed}: ${why}\n${steps.join("\n")}`);
          };
          for (let step = 0; step < 60; step++) {
            const before = storage.snapshot();
            const destroyedBefore = fake.destroyed.length;
            const op = pick([
              "acquire",
              "replay",
              "release",
              "time",
              "reconcile",
              "answer",
              "rebuild",
            ]);
            if (op === "acquire" || op === "replay") {
              const key = pick(KEYS);
              const held = before.get(key);
              const replay = op === "replay" && held !== undefined;
              const installationId = replay ? held.installationId : pick([1, 1, 2, 3]);
              const acceptedAt = replay
                ? held.ceiling - Slots.JOB_CEILING_MS
                : yield* Clock.currentTimeMillis;
              const got = yield* slots.acquire({ key, installationId, acceptedAt });
              steps.push(`${op} ${key} i${installationId} -> ${got._tag}`);
              saw(got._tag === "AtCapacity" ? `AtCapacity ${got.scope}` : got._tag);
              if (held !== undefined && got._tag === "Acquired") fail("a held key acquired again");
              if (replay && (got._tag !== "Held" || got.lease.ceiling !== held.ceiling)) {
                fail("a replay did not return the lease it holds");
              }
              if (got._tag === "AtCapacity") {
                const mine = [...before.values()].filter(
                  (l) => l.installationId === installationId,
                ).length;
                const full =
                  got.scope === "total"
                    ? before.size >= limits.total
                    : mine >= limits.perInstallation;
                if (!full) fail(`refused at ${got.scope} capacity with room`);
              }
            } else if (op === "release") {
              const key = pick(KEYS);
              const held = before.get(key);
              if (held !== undefined) mayFree.add(id(held));
              yield* slots.release(key);
              steps.push(`release ${key}`);
            } else if (op === "time") {
              const by = pick([1, 10, 30, 60]) * MIN;
              yield* TestClock.adjust(by);
              steps.push(`time +${by / MIN}m`);
            } else if (op === "reconcile") {
              reconciling.push(yield* Effect.forkChild(slots.reconcile));
              steps.push("reconcile");
            } else if (op === "answer") {
              const open = fake.calls.filter((c) => !Deferred.isDoneUnsafe(c.reply));
              if (open.length > 0) {
                const call = pick(open);
                const reply = pick(["stopped", "running", "throws", "hangs"] as const);
                if (reply === "stopped") mayFree.add(id(call));
                if (storage.snapshot().get(call.key)?.ceiling !== call.ceiling)
                  saw("answer about a lease gone");
                yield* fake.settle(call, reply);
                steps.push(`answer ${call.key} ${reply}`);
              }
            } else {
              // Evicted: whatever was in flight is gone; only storage is left.
              for (const f of reconciling) yield* Fiber.interrupt(f);
              reconciling = [];
              slots = yield* JobSlots.make(storage, fake.runner, limits);
              steps.push("rebuild");
              saw("rebuild");
            }
            yield* settleDown;
            const after = storage.snapshot();
            const perInstallation = new Map<number, number>();
            for (const l of after.values()) {
              perInstallation.set(
                l.installationId,
                (perInstallation.get(l.installationId) ?? 0) + 1,
              );
            }
            if (after.size > limits.total) fail("over the total limit");
            for (const n of perInstallation.values())
              if (n > limits.perInstallation) fail("over the installation limit");
            // A container is destroyed only on a lease's third failure.
            for (const key of fake.destroyed.slice(destroyedBefore)) {
              if (before.get(key)?.failures !== Slots.FAILURES_MAX - 1)
                fail(`${key} destroyed early`);
            }
            for (const lease of before.values()) {
              const kept = after.get(lease.key);
              const same = kept !== undefined && kept.ceiling === lease.ceiling;
              const abandoned = fake.destroyed.slice(destroyedBefore).includes(lease.key);
              if (!same && !mayFree.has(id(lease)) && !abandoned)
                fail(`${id(lease)} freed by nothing`);
              if (!same) saw(abandoned ? "freed: abandoned" : "freed");
              if (same && kept.failures > lease.failures) saw("failure counted");
              if (same && kept.failures < lease.failures) fail(`${id(lease)} lost a failure`);
              if (same && kept.failures > lease.failures + 1) fail(`${id(lease)} counted twice`);
              if (same && kept.failures >= Slots.FAILURES_MAX)
                fail(`${id(lease)} kept past FAILURES_MAX`);
            }
            for (const call of fake.calls) {
              if (call.askedAt < call.ceiling + Slots.GRACE_MS)
                fail(`asked about ${id(call)} before due`);
            }
          }
          for (const f of reconciling) yield* Fiber.interrupt(f);
        }
        for (const what of [
          "Acquired",
          "Held",
          "AtCapacity installation",
          "AtCapacity total",
          "freed",
          "freed: abandoned",
          "failure counted",
          "answer about a lease gone",
          "rebuild",
        ]) {
          expect(reached.get(what) ?? 0, what).toBeGreaterThan(3);
        }
      }),
    60_000,
  );
});
