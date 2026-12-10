// The job slots' object, as its logic runs over its storage, a runner and a clock: here an
// in-memory storage that survives a rebuild and yields between its reads and writes, a fake runner
// whose answers the test chooses, and the test clock.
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

/** How the fake runner answers a call: the test settles each one, or leaves it. */
type Reply = "stopped" | "running" | "throws" | "hangs";

interface Call {
  readonly key: string;
  readonly attempt: string;
  readonly ceiling: number;
  readonly askedAt: number;
  readonly reply: Deferred.Deferred<"stopped" | "running", string>;
  /** Its asker gave up on it: timed out, or was interrupted. */
  gone: boolean;
}

const fakeRunner = (storage?: ReturnType<typeof JobSlots.memoryStorage>) => {
  const calls: Array<Call> = [];
  /** Each destroy, with the lease storage held for its key when it was called. */
  const destroyed: Array<{ key: string; attempt: string; held: Slots.Lease | undefined }> = [];
  const destroyFails = new Set<string>();
  const destroyHangs = new Set<string>();
  const runner: JobSlots.Runner = {
    reconcile: (lease) =>
      Effect.gen(function* () {
        const reply = yield* Deferred.make<"stopped" | "running", string>();
        const call: Call = {
          ...lease,
          askedAt: yield* Clock.currentTimeMillis,
          reply,
          gone: false,
        };
        calls.push(call);
        return yield* Deferred.await(reply).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              call.gone = true;
            }),
          ),
        );
      }),
    destroy: (lease) =>
      destroyHangs.has(lease.key)
        ? Effect.never
        : destroyFails.has(lease.key)
          ? Effect.fail("destroy failed")
          : Effect.sync(() => {
              destroyed.push({ ...lease, held: storage?.snapshot().get(lease.key) });
            }),
  };
  const settle = (call: Call, reply: Reply) =>
    reply === "hangs"
      ? Effect.void
      : reply === "throws"
        ? Deferred.fail(call.reply, "threw").pipe(Effect.asVoid)
        : Deferred.succeed(call.reply, reply).pipe(Effect.asVoid);
  return { runner, calls, destroyed, destroyFails, destroyHangs, settle };
};

/** Lets every fiber run until it waits on something. */
const settleDown = Effect.gen(function* () {
  for (let i = 0; i < 40; i++) yield* Effect.yieldNow;
});

const setup = Effect.gen(function* () {
  const storage = JobSlots.memoryStorage();
  const fake = fakeRunner(storage);
  const slots = yield* JobSlots.make(storage, fake.runner);
  return { storage, fake, slots };
});

const request = (key: string, installationId = 1, acceptedAt = 0, attempt = `a${acceptedAt}`) => ({
  key,
  installationId,
  attempt,
  acceptedAt,
});

/** Runs reconcile rounds, each answered `reply`, and returns the last round's report. */
const rounds = (
  { fake, slots }: Effect.Success<typeof setup>,
  n: number,
  reply: Reply,
): Effect.Effect<JobSlots.Report> =>
  Effect.gen(function* () {
    let report: JobSlots.Report = { released: [], kept: [], abandoned: [] };
    for (let round = 1; round <= n; round++) {
      const fiber = yield* Effect.forkChild(slots.reconcile);
      yield* settleDown;
      yield* fake.settle(fake.calls.at(-1) as Call, reply);
      yield* settleDown;
      yield* TestClock.adjust(JobSlots.ANSWER_WITHIN_MS);
      report = yield* Fiber.join(fiber);
    }
    return report;
  });

describe("JobSlots", () => {
  it.effect("acquire and release go through storage, and survive a rebuild", () =>
    Effect.gen(function* () {
      const { storage, fake, slots } = yield* setup;
      expect((yield* slots.acquire(request("a")))._tag).toBe("Acquired");
      const rebuilt = yield* JobSlots.make(storage, fake.runner);
      expect((yield* rebuilt.acquire(request("a")))._tag).toBe("Held");
      expect(yield* rebuilt.release("a", "a0")).toBe(true);
      expect(yield* rebuilt.release("a", "a0")).toBe(false);
      expect(storage.snapshot().size).toBe(0);
    }),
  );

  it.effect("a late release from an earlier attempt leaves a later attempt's lease", () =>
    Effect.gen(function* () {
      const { storage, slots } = yield* setup;
      yield* slots.acquire(request("k", 1, 0));
      yield* slots.acquire(request("k", 1, MIN));
      expect(yield* slots.release("k", "a0")).toBe(false);
      expect(storage.snapshot().get("k")?.attempt).toBe(`a${MIN}`);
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
      expect(fake.calls.map((c) => [c.key, c.attempt, c.ceiling])).toEqual([
        ["old", "a0", Slots.JOB_CEILING_MS],
      ]);
      yield* fake.settle(fake.calls[0] as Call, "stopped");
      expect(yield* Fiber.join(fiber)).toEqual({ released: ["old"], kept: [], abandoned: [] });
      expect([...storage.snapshot().keys()]).toEqual(["new"]);
    }),
  );

  for (const reply of ["running", "throws", "hangs"] as const) {
    it.effect(
      `a runner that ${reply} has its lease freed and its container destroyed on the third round`,
      () =>
        Effect.gen(function* () {
          const s = yield* setup;
          yield* s.slots.acquire(request("k"));
          yield* TestClock.setTime(DUE);
          expect((yield* rounds(s, Slots.FAILURES_MAX - 1, reply)).kept).toEqual(["k"]);
          expect(s.storage.snapshot().get("k")?.failures).toBe(Slots.FAILURES_MAX - 1);
          expect(s.fake.destroyed).toEqual([]);
          const report = yield* rounds(s, 1, reply);
          expect(report.abandoned).toEqual([{ key: "k", destroyed: true }]);
          expect(s.fake.destroyed.map((d) => [d.key, d.attempt])).toEqual([["k", "a0"]]);
          expect(s.storage.snapshot().size).toBe(0);
        }),
    );
  }

  for (const how of ["fails", "hangs"] as const) {
    it.effect(`a broken runner's lease is freed even when destroying its container ${how}`, () =>
      Effect.gen(function* () {
        const s = yield* setup;
        yield* s.slots.acquire(request("k"));
        (how === "fails" ? s.fake.destroyFails : s.fake.destroyHangs).add("k");
        yield* TestClock.setTime(DUE);
        yield* rounds(s, Slots.FAILURES_MAX - 1, "throws");
        const fiber = yield* Effect.forkChild(s.slots.reconcile);
        yield* settleDown;
        yield* s.fake.settle(s.fake.calls.at(-1) as Call, "throws");
        yield* settleDown;
        yield* TestClock.adjust(JobSlots.ANSWER_WITHIN_MS);
        expect((yield* Fiber.join(fiber)).abandoned).toEqual([{ key: "k", destroyed: false }]);
        expect(s.storage.snapshot().size).toBe(0);
      }),
    );
  }

  it.effect("a stale third failure destroys nothing of a lease taken since", () =>
    Effect.gen(function* () {
      const s = yield* setup;
      yield* s.slots.acquire(request("k", 1, 0));
      yield* TestClock.setTime(DUE);
      yield* rounds(s, Slots.FAILURES_MAX - 1, "throws");
      const fiber = yield* Effect.forkChild(s.slots.reconcile);
      yield* settleDown;
      yield* s.slots.release("k", "a0");
      yield* s.slots.acquire(request("k", 1, DUE + 1_000));
      yield* s.fake.settle(s.fake.calls.at(-1) as Call, "throws");
      expect(yield* Fiber.join(fiber)).toEqual({ released: [], kept: [], abandoned: [] });
      expect(s.fake.destroyed).toEqual([]);
      expect(s.storage.snapshot().get("k")?.attempt).toBe(`a${DUE + 1_000}`);
    }),
  );

  it.effect("a release while a verdict is being written is not undone by it", () =>
    Effect.gen(function* () {
      // Storage whose writes wait for the test, so the verdict holds between its read and write.
      const inner = JobSlots.memoryStorage();
      const gate = yield* Deferred.make<void>();
      let gated = false;
      const storage: JobSlots.Storage = {
        ...inner,
        put: (lease) =>
          Effect.andThen(gated ? Deferred.await(gate) : Effect.void, inner.put(lease)),
      };
      const fake = fakeRunner(inner);
      const slots = yield* JobSlots.make(storage, fake.runner);
      yield* slots.acquire(request("k"));
      yield* TestClock.setTime(DUE);
      gated = true;
      const fiber = yield* Effect.forkChild(slots.reconcile);
      yield* settleDown;
      yield* fake.settle(fake.calls[0] as Call, "running");
      yield* settleDown;
      const release = yield* Effect.forkChild(slots.release("k", "a0"));
      yield* settleDown;
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(fiber);
      expect(yield* Fiber.join(release)).toBe(true);
      expect(inner.snapshot().size).toBe(0);
    }),
  );

  it.effect("a late answer from an older round does not undo a newer round's count", () =>
    Effect.gen(function* () {
      const s = yield* setup;
      yield* s.slots.acquire(request("k"));
      yield* TestClock.setTime(DUE);
      const late = yield* Effect.forkChild(s.slots.reconcile);
      yield* settleDown;
      for (let round = 1; round <= 2; round++) {
        const fiber = yield* Effect.forkChild(s.slots.reconcile);
        yield* settleDown;
        yield* s.fake.settle(s.fake.calls.at(-1) as Call, "running");
        yield* Fiber.join(fiber);
      }
      expect(s.storage.snapshot().get("k")?.failures).toBe(2);
      yield* s.fake.settle(s.fake.calls[0] as Call, "throws");
      expect((yield* Fiber.join(late)).kept).toEqual([]);
      expect(s.storage.snapshot().get("k")?.failures).toBe(2);
    }),
  );

  it.effect(
    "asks ASKED_AT_ONCE runners at a time, and a hung one holds up none past its time",
    () =>
      Effect.gen(function* () {
        const s = yield* setup;
        const n = JobSlots.ASKED_AT_ONCE + 2;
        for (let i = 0; i < n; i++) yield* s.slots.acquire(request(`k${i}`, i, i));
        yield* TestClock.setTime(DUE + n);
        const fiber = yield* Effect.forkChild(s.slots.reconcile);
        yield* settleDown;
        expect(s.fake.calls.length).toBe(JobSlots.ASKED_AT_ONCE);
        yield* s.fake.settle(s.fake.calls[1] as Call, "stopped");
        yield* settleDown;
        expect(s.fake.calls.length).toBe(JobSlots.ASKED_AT_ONCE + 1);
        yield* TestClock.adjust(JobSlots.ANSWER_WITHIN_MS);
        yield* settleDown;
        expect(s.fake.calls.length).toBe(n);
        yield* TestClock.adjust(JobSlots.ANSWER_WITHIN_MS);
        const report = yield* Fiber.join(fiber);
        expect(report.released).toEqual(["k1"]);
        expect(report.kept.length).toBe(n - 1);
      }),
  );
});

// ---------------------------------------------------------------------------------------------
// The model test: seeded random interleavings of every operation, late messages from earlier
// attempts, and the object rebuilt from its storage at any point, checked after every step.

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
    "holds its bounds, frees a lease only for its own attempt, and destroys only what it abandons",
    () =>
      Effect.gen(function* () {
        // Limits small enough to reach, and above ASKED_AT_ONCE so the concurrency bound is too.
        const limits: Slots.Limits = { perInstallation: 6, total: 10 };
        const reached = new Map<string, number>();
        const saw = (what: string) => reached.set(what, (reached.get(what) ?? 0) + 1);
        for (let seed = 1; seed <= 100; seed++) {
          const next = random(seed);
          const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(next() * xs.length)] as T;
          const storage = JobSlots.memoryStorage();
          const fake = fakeRunner(storage);
          let slots = yield* JobSlots.make(storage, fake.runner, limits);
          let reconciling: Array<Fiber.Fiber<JobSlots.Report, never>> = [];
          const id = (l: { key: string; attempt: string }) => `${l.key}#${l.attempt}`;
          // What may free each lease: its own release, a stop answered for it, or a later attempt.
          const mayFree = new Set<string>();
          const attempts = new Map<string, Array<string>>();
          const steps: Array<string> = [];
          const fail = (why: string) => {
            throw new Error(`seed ${seed}: ${why}\n${steps.join("\n")}`);
          };
          for (let step = 0; step < 80; step++) {
            const before = storage.snapshot();
            const destroyedBefore = fake.destroyed.length;
            const op = pick([
              "acquire",
              "acquire",
              "replay",
              "release",
              "late release",
              "time",
              "reconcile",
              "answer",
              "answer",
              "rebuild",
            ]);
            let released: string | undefined;
            if (op === "acquire" || op === "replay") {
              const key = pick(KEYS);
              const held = before.get(key);
              const replay = op === "replay" && held !== undefined;
              const now = yield* Clock.currentTimeMillis;
              const req = replay
                ? {
                    key,
                    installationId: held.installationId,
                    attempt: held.attempt,
                    acceptedAt: held.ceiling - Slots.JOB_CEILING_MS,
                  }
                : {
                    key,
                    installationId: Number(key.slice(3)) % 2,
                    attempt: `${seed}.${step}`,
                    acceptedAt: now,
                  };
              attempts.set(key, [...(attempts.get(key) ?? []), req.attempt]);
              const got = yield* slots.acquire(req);
              steps.push(`${op} ${id(req)} -> ${got._tag}`);
              saw(got._tag === "AtCapacity" ? `AtCapacity ${got.scope}` : got._tag);
              if (held !== undefined && got._tag === "Acquired") {
                if (req.acceptedAt + Slots.JOB_CEILING_MS <= held.ceiling)
                  fail("an earlier attempt replaced a later one");
                mayFree.add(id(held));
                saw("replaced");
              }
              if (replay && (got._tag !== "Held" || got.lease.ceiling !== held.ceiling))
                fail("a replay moved its lease");
              if (got._tag === "AtCapacity") {
                const mine = [...before.values()].filter(
                  (l) => l.installationId === req.installationId,
                ).length;
                const full =
                  got.scope === "total"
                    ? before.size >= limits.total
                    : mine >= limits.perInstallation;
                if (!full) fail(`refused at ${got.scope} capacity with room`);
              }
            } else if (op === "release" || op === "late release") {
              const key = pick(KEYS);
              const held = before.get(key);
              const earlier = (attempts.get(key) ?? []).filter((a) => a !== held?.attempt);
              const attempt =
                op === "release" ? held?.attempt : earlier.length > 0 ? pick(earlier) : undefined;
              if (attempt !== undefined) {
                if (op === "release") {
                  mayFree.add(id({ key, attempt }));
                  released = id({ key, attempt });
                }
                yield* slots.release(key, attempt);
                steps.push(`${op} ${key}#${attempt}`);
                saw(op);
              }
            } else if (op === "time") {
              yield* TestClock.adjust(pick([1, 10, 30, 60]) * MIN);
              steps.push("time");
            } else if (op === "reconcile") {
              reconciling.push(yield* Effect.forkChild(slots.reconcile));
              steps.push("reconcile");
            } else if (op === "answer") {
              const open = fake.calls.filter((c) => !Deferred.isDoneUnsafe(c.reply));
              if (open.length > 0) {
                const call = pick(open);
                const reply = pick(["stopped", "running", "throws", "hangs"] as const);
                if (reply === "stopped") mayFree.add(id(call));
                const current = storage.snapshot().get(call.key);
                if (current?.attempt !== call.attempt || current.ceiling !== call.ceiling)
                  saw("answer about a lease gone");
                yield* fake.settle(call, reply);
                steps.push(`answer ${id(call)} ${reply}`);
              }
            } else {
              for (const f of reconciling) yield* Fiber.interrupt(f);
              reconciling = [];
              slots = yield* JobSlots.make(storage, fake.runner, limits);
              steps.push("rebuild");
              saw("rebuild");
            }
            yield* settleDown;
            const after = storage.snapshot();
            const perInstallation = new Map<number, number>();
            for (const l of after.values())
              perInstallation.set(
                l.installationId,
                (perInstallation.get(l.installationId) ?? 0) + 1,
              );
            if (after.size > limits.total) fail("over the total limit");
            for (const n of perInstallation.values())
              if (n > limits.perInstallation) fail("over the installation limit");
            if (released !== undefined && [...after.values()].some((l) => id(l) === released))
              fail(`${released} not released`);
            const destroyedNow = fake.destroyed.slice(destroyedBefore);
            for (const d of destroyedNow) {
              if (d.held?.attempt !== d.attempt || d.held.failures !== Slots.FAILURES_MAX - 1) {
                fail(
                  `destroyed ${id(d)} while storage held ${d.held === undefined ? "nothing" : id(d.held)}`,
                );
              }
              saw("destroyed");
            }
            for (const lease of before.values()) {
              const kept = after.get(lease.key);
              const same = kept !== undefined && kept.attempt === lease.attempt;
              const abandoned = destroyedNow.some((d) => id(d) === id(lease));
              if (!same && !mayFree.has(id(lease)) && !abandoned)
                fail(`${id(lease)} freed by nothing`);
              if (!same) saw(abandoned ? "freed: abandoned" : "freed");
              if (same && kept.failures < lease.failures) fail(`${id(lease)} lost a failure`);
              if (same && kept.failures > lease.failures + 1) fail(`${id(lease)} counted twice`);
              if (same && kept.failures >= Slots.FAILURES_MAX)
                fail(`${id(lease)} kept past FAILURES_MAX`);
            }
            for (const call of fake.calls) {
              if (call.askedAt < call.ceiling + Slots.GRACE_MS)
                fail(`asked about ${id(call)} before due`);
            }
            const now = yield* Clock.currentTimeMillis;
            const waiting = fake.calls.filter(
              (c) =>
                !c.gone &&
                !Deferred.isDoneUnsafe(c.reply) &&
                c.askedAt + JobSlots.ANSWER_WITHIN_MS > now,
            );
            if (waiting.length > JobSlots.ASKED_AT_ONCE * Math.max(1, reconciling.length))
              fail("asked too many at once");
            if (waiting.length === JobSlots.ASKED_AT_ONCE) saw("asked at once: the bound");
            // What a finished reconcile reports is what happened.
            for (const f of reconciling) {
              const done = f.pollUnsafe();
              if (done !== undefined && done._tag === "Success") {
                const report = done.value;
                for (const a of report.abandoned) {
                  if (!fake.destroyed.some((d) => d.key === a.key) && a.destroyed)
                    fail(`${a.key} reported destroyed`);
                }
                saw("report");
              }
            }
          }
          for (const f of reconciling) yield* Fiber.interrupt(f);
        }
        for (const what of [
          "Acquired",
          "Held",
          "replaced",
          "AtCapacity installation",
          "AtCapacity total",
          "freed",
          "freed: abandoned",
          "destroyed",
          "answer about a lease gone",
          "late release",
          "rebuild",
          "report",
        ]) {
          expect(reached.get(what) ?? 0, what).toBeGreaterThan(2);
        }
      }),
    120_000,
  );
});
