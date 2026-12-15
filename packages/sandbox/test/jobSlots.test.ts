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
  readonly attempt: number;
  readonly ceiling: number;
  readonly askedAt: number;
  readonly reply: Deferred.Deferred<"stopped" | "running", string>;
  /** Its asker gave up on it: timed out, or was interrupted. */
  gone: boolean;
}

const fakeRunner = (storage?: ReturnType<typeof JobSlots.memoryStorage>) => {
  const calls: Array<Call> = [];
  /** Each destroy, with the lease storage held for its key when it was called. */
  const destroyed: Array<{ key: string; attempt: number; held: Slots.Lease | undefined }> = [];
  /** The confirmations asked before a later attempt takes a lease: settled as calls are. */
  const confirms: Array<Call> = [];
  const destroyFails = new Set<string>();
  const destroyHangs = new Set<string>();
  const runner: JobSlots.Runner = {
    confirm: (lease) =>
      Effect.gen(function* () {
        const reply = yield* Deferred.make<"stopped" | "running", string>();
        const call: Call = {
          ...lease,
          askedAt: yield* Clock.currentTimeMillis,
          reply,
          gone: false,
        };
        confirms.push(call);
        return yield* Deferred.await(reply);
      }),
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
  return { runner, calls, confirms, destroyed, destroyFails, destroyHangs, settle };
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

const request = (key: string, installationId = 1, acceptedAt = 0, attempt = 1) => ({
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
      // The next round comes RETRY_MS on, as a lease kept is asked again then.
      yield* TestClock.adjust(JobSlots.RETRY_MS);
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
      expect(yield* rebuilt.release("a", 1)).toBe(true);
      expect(yield* rebuilt.release("a", 1)).toBe(false);
      expect(storage.snapshot().size).toBe(0);
    }),
  );

  it.effect("a release said again writes nothing", () =>
    Effect.gen(function* () {
      const { storage, slots } = yield* setup;
      yield* slots.acquire(request("k", 1, 0, 1));
      yield* slots.release("k", 1);
      const once = (yield* storage.seen).get("k");
      yield* TestClock.adjust(MIN);
      yield* slots.release("k", 1);
      expect((yield* storage.seen).get("k")).toEqual(once);
    }),
  );

  it.effect("a key's fence only rises: a later release of an earlier attempt lowers nothing", () =>
    Effect.gen(function* () {
      const { storage, slots } = yield* setup;
      // Attempt 2, stamped later, released; then attempt 1's release, stamped earlier, arrives.
      yield* slots.release("k", 2, 2 * MIN);
      yield* slots.release("k", 1, MIN);
      expect((yield* storage.fences).get("k")).toEqual({
        attempt: 2,
        until: 2 * MIN + Slots.ACQUIRE_WITHIN_MS,
      });
      // Attempt 1 stamped later than attempt 2: the fence stands until the later of the two.
      yield* slots.release("k", 1, 5 * MIN);
      expect((yield* storage.fences).get("k")).toEqual({
        attempt: 2,
        until: 5 * MIN + Slots.ACQUIRE_WITHIN_MS,
      });
      // Either attempt's acquire, arriving in its window, takes nothing.
      for (const [attempt, at] of [
        [2, 2 * MIN],
        [1, 5 * MIN],
      ] as const) {
        yield* TestClock.setTime(at);
        expect((yield* slots.acquire(request("k", 1, at, attempt)))._tag).toBe("Superseded");
      }
      expect(storage.snapshot().has("k")).toBe(false);
    }),
  );

  it.effect("a late release from an earlier attempt leaves a later attempt's lease", () =>
    Effect.gen(function* () {
      const { storage, slots } = yield* setup;
      yield* slots.acquire(request("k", 1, 0, 1));
      yield* slots.release("k", 1);
      yield* slots.acquire(request("k", 1, 0, 2));
      expect(yield* slots.release("k", 1)).toBe(false);
      expect(storage.snapshot().get("k")?.attempt).toBe(2);
    }),
  );

  it.effect("reconcile asks the runner about due leases only, and frees one it says stopped", () =>
    Effect.gen(function* () {
      const { storage, fake, slots } = yield* setup;
      yield* slots.acquire(request("old", 1, 0));
      // Accepted half an hour on, by the slots' clock as by its runner's.
      yield* TestClock.setTime(30 * MIN);
      yield* slots.acquire(request("new", 1, 30 * MIN));
      yield* TestClock.setTime(DUE);
      const fiber = yield* Effect.forkChild(slots.reconcile);
      yield* settleDown;
      expect(fake.calls.map((c) => [c.key, c.attempt, c.ceiling])).toEqual([
        ["old", 1, Slots.JOB_CEILING_MS],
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
          expect(s.fake.destroyed.map((d) => [d.key, d.attempt])).toEqual([["k", 1]]);
          expect(s.storage.snapshot().size).toBe(0);
        }),
    );
  }

  for (const how of ["fails", "hangs"] as const) {
    it.effect(`a broken runner's lease is kept while destroying its container ${how}`, () =>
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
        // Its container may still run: the lease stays, asked about again next round.
        expect((yield* Fiber.join(fiber)).abandoned).toEqual([{ key: "k", destroyed: false }]);
        expect(s.storage.snapshot().size).toBe(1);
      }),
    );
  }

  it.effect(
    "a broken runner's lease, its destroy failed, is asked about again only a retry on",
    () =>
      Effect.gen(function* () {
        const s = yield* setup;
        yield* s.slots.acquire(request("k"));
        s.fake.destroyFails.add("k");
        yield* TestClock.setTime(DUE);
        yield* rounds(s, Slots.FAILURES_MAX - 1, "throws");
        const fiber = yield* Effect.forkChild(s.slots.reconcile);
        yield* settleDown;
        yield* s.fake.settle(s.fake.calls.at(-1) as Call, "throws");
        expect((yield* Fiber.join(fiber)).abandoned).toEqual([{ key: "k", destroyed: false }]);
        const asked = s.fake.calls.length;
        // A round a second on asks nothing: the lease is next due a retry after the round began.
        yield* TestClock.adjust(1_000);
        expect(yield* s.slots.reconcile).toEqual({ released: [], kept: [], abandoned: [] });
        expect(s.fake.calls.length).toBe(asked);
      }),
  );

  it.effect("a stale third failure destroys nothing of a lease taken since", () =>
    Effect.gen(function* () {
      const s = yield* setup;
      yield* s.slots.acquire(request("k", 1, 0));
      yield* TestClock.setTime(DUE);
      yield* rounds(s, Slots.FAILURES_MAX - 1, "throws");
      const fiber = yield* Effect.forkChild(s.slots.reconcile);
      yield* settleDown;
      yield* s.slots.release("k", 1);
      yield* s.slots.acquire(request("k", 1, yield* Clock.currentTimeMillis, 2));
      yield* s.fake.settle(s.fake.calls.at(-1) as Call, "throws");
      expect(yield* Fiber.join(fiber)).toEqual({ released: [], kept: [], abandoned: [] });
      expect(s.fake.destroyed).toEqual([]);
      expect(s.storage.snapshot().get("k")?.attempt).toBe(2);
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
      const release = yield* Effect.forkChild(slots.release("k", 1));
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
        if (round > 1) yield* TestClock.adjust(JobSlots.RETRY_MS);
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

describe("JobSlots, attempt after attempt", () => {
  it.effect(
    "a later attempt takes the lease, in the same slot, only once the earlier one is confirmed stopped",
    () =>
      Effect.gen(function* () {
        const s = yield* setup;
        yield* s.slots.acquire(request("k", 1, 0, 1));
        for (const [reply, want] of [
          ["running", "Busy"],
          ["throws", "Busy"],
          ["stopped", "Acquired"],
        ] as const) {
          const fiber = yield* Effect.forkChild(s.slots.acquire(request("k", 1, 0, 2)));
          yield* settleDown;
          const asked = s.fake.confirms.at(-1) as Call;
          expect([asked.key, asked.attempt]).toEqual(["k", 1]);
          yield* s.fake.settle(asked, reply);
          expect((yield* Fiber.join(fiber))._tag, reply).toBe(want);
        }
        expect(s.storage.snapshot().get("k")?.attempt).toBe(2);
        expect(s.storage.snapshot().size).toBe(1);
        // Reconcile was never asked: a confirmation is not a reconcile.
        expect(s.fake.calls).toEqual([]);
      }),
  );

  it.effect(
    "a reconcile's answer about attempt 1 changes nothing once a confirmed attempt 2 holds the key",
    () =>
      Effect.gen(function* () {
        const s = yield* setup;
        yield* s.slots.acquire(request("k", 1, 0, 1));
        yield* TestClock.setTime(DUE);
        const reconciling = yield* Effect.forkChild(s.slots.reconcile);
        yield* settleDown;
        const replacing = yield* Effect.forkChild(
          s.slots.acquire(request("k", 1, DUE - Slots.ACQUIRE_WITHIN_MS, 2)),
        );
        yield* settleDown;
        yield* s.fake.settle(s.fake.confirms.at(-1) as Call, "stopped");
        yield* Fiber.join(replacing);
        expect(s.storage.snapshot().get("k")?.attempt).toBe(2);
        yield* s.fake.settle(s.fake.calls[0] as Call, "running");
        expect((yield* Fiber.join(reconciling)).kept).toEqual([]);
        expect(s.storage.snapshot().get("k")).toMatchObject({ attempt: 2, failures: 0 });
      }),
  );

  it.effect(
    "a confirmation of attempt 1 does not let attempt 3 evict an attempt 2 that took the key since",
    () =>
      Effect.gen(function* () {
        const s = yield* setup;
        yield* s.slots.acquire(request("k", 1, 0, 1));
        const third = yield* Effect.forkChild(s.slots.acquire(request("k", 1, 0, 3)));
        yield* settleDown;
        const second = yield* Effect.forkChild(s.slots.acquire(request("k", 1, 0, 2)));
        yield* settleDown;
        const [forThird, forSecond] = s.fake.confirms as [Call, Call];
        expect([forThird.attempt, forSecond.attempt]).toEqual([1, 1]);
        yield* s.fake.settle(forSecond, "stopped");
        expect((yield* Fiber.join(second))._tag).toBe("Acquired");
        yield* s.fake.settle(forThird, "stopped");
        expect((yield* Fiber.join(third))._tag).toBe("Busy");
        expect(s.storage.snapshot().get("k")?.attempt).toBe(2);
      }),
  );

  it.effect(
    "a confirmation that never comes leaves the earlier lease, and the later one busy",
    () =>
      Effect.gen(function* () {
        const s = yield* setup;
        yield* s.slots.acquire(request("k", 1, 0, 1));
        const fiber = yield* Effect.forkChild(s.slots.acquire(request("k", 1, 0, 2)));
        yield* settleDown;
        yield* TestClock.adjust(JobSlots.ANSWER_WITHIN_MS);
        expect((yield* Fiber.join(fiber))._tag).toBe("Busy");
        expect(s.storage.snapshot().get("k")?.attempt).toBe(1);
      }),
  );

  it.effect("an earlier attempt's late acquire, after the later one released, is refused", () =>
    Effect.gen(function* () {
      const s = yield* setup;
      yield* TestClock.setTime(70_000);
      yield* s.slots.acquire(request("k", 1, 70_000, 2));
      yield* s.slots.release("k", 2);
      expect((yield* s.slots.acquire(request("k", 1, 30_000, 1)))._tag).toBe("Superseded");
      // Nor does the released attempt come back.
      expect((yield* s.slots.acquire(request("k", 1, 70_000, 2)))._tag).toBe("Superseded");
      expect(s.storage.snapshot().size).toBe(0);
    }),
  );

  it.effect("an attempt released before its acquire lands takes nothing when it does", () =>
    Effect.gen(function* () {
      const s = yield* setup;
      // Released with no lease yet: its acquire is still on its way.
      expect(yield* s.slots.release("k", 1)).toBe(false);
      expect((yield* s.slots.acquire(request("k", 1, 0, 1)))._tag).toBe("Superseded");
      // So too while an earlier attempt holds the key: no confirmation is asked to take it over.
      yield* s.slots.acquire(request("j", 1, 0, 1));
      expect(yield* s.slots.release("j", 2)).toBe(false);
      const fiber = yield* Effect.forkChild(s.slots.acquire(request("j", 1, 0, 2)));
      yield* settleDown;
      expect(s.fake.confirms).toEqual([]);
      expect((yield* Fiber.join(fiber))._tag).toBe("Superseded");
      // A late release of an earlier attempt does not undo it.
      expect(yield* s.slots.release("k", 0)).toBe(false);
      expect((yield* s.slots.acquire(request("k", 1, 0, 1)))._tag).toBe("Superseded");
      expect(s.storage.snapshot().get("j")?.attempt).toBe(1);
      expect(s.storage.snapshot().has("k")).toBe(false);
    }),
  );

  it.effect("a retry in the same millisecond is a later attempt; a delayed acquire is stale", () =>
    Effect.gen(function* () {
      const s = yield* setup;
      yield* TestClock.setTime(1_000);
      yield* s.slots.acquire(request("k", 1, 1_000, 1));
      yield* s.slots.release("k", 1);
      expect((yield* s.slots.acquire(request("k", 1, 1_000, 2)))._tag).toBe("Acquired");
      yield* TestClock.setTime(1_000 + Slots.ACQUIRE_WITHIN_MS + 1);
      expect((yield* s.slots.acquire(request("j", 1, 1_000, 1)))._tag).toBe("Stale");
    }),
  );

  it.effect("reconcile forgets a key's attempts SEEN_FOR after its lease is gone", () =>
    Effect.gen(function* () {
      const s = yield* setup;
      yield* s.slots.acquire(request("k", 1, 0, 1));
      yield* s.slots.release("k", 1);
      yield* TestClock.setTime(Slots.SEEN_FOR_MS - 1);
      yield* s.slots.reconcile;
      expect(s.storage.seenSnapshot().has("k")).toBe(true);
      yield* TestClock.setTime(Slots.SEEN_FOR_MS);
      yield* s.slots.reconcile;
      expect(s.storage.seenSnapshot().has("k")).toBe(false);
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
    "holds its bounds, frees or replaces a lease only for its own attempt, and grants no earlier attempt",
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
          let acquiring: Array<{
            req: Slots.AcquireRequest;
            fiber: Fiber.Fiber<JobSlots.Acquire, never>;
          }> = [];
          const id = (l: { key: string; attempt: number }) => `${l.key}#${l.attempt}`;
          // What may free or replace each lease: its own release, or a stop answered for it.
          const mayFree = new Set<string>();
          /** Each key's attempts asked for, with when each was accepted. */
          const attempts = new Map<string, Array<{ attempt: number; acceptedAt: number }>>();
          /** Each key's attempts granted a lease, and those released. */
          const granted = new Map<string, Set<number>>();
          const releasedAttempts = new Set<string>();
          const steps: Array<string> = [];
          const fail = (why: string) => {
            throw new Error(`seed ${seed}: ${why}\n${steps.join("\n")}`);
          };
          for (let step = 0; step < 90; step++) {
            const before = storage.snapshot();
            const destroyedBefore = fake.destroyed.length;
            const now = yield* Clock.currentTimeMillis;
            const op = pick([
              "acquire",
              "acquire",
              "replay",
              "late acquire",
              "late acquire",
              "release",
              "late release",
              "time",
              "reconcile",
              "round later",
              "answer",
              "answer",
              "rebuild",
            ]);
            let released: string | undefined;
            if (op === "acquire" || op === "replay" || op === "late acquire") {
              const key = pick(KEYS);
              const held = before.get(key);
              const tried = attempts.get(key) ?? [];
              const highest = Math.max(0, ...tried.map((t) => t.attempt));
              let req: Slots.AcquireRequest | undefined;
              if (op === "acquire") {
                req = {
                  key,
                  installationId: Number(key.slice(3)) % 2,
                  attempt: highest + 1,
                  acceptedAt: now,
                };
              } else if (op === "replay" && held !== undefined) {
                req = {
                  key,
                  installationId: held.installationId,
                  attempt: held.attempt,
                  acceptedAt: held.ceiling - Slots.JOB_CEILING_MS,
                };
              } else if (op === "late acquire" && tried.length > 0) {
                const t = pick(tried);
                req = {
                  key,
                  installationId: Number(key.slice(3)) % 2,
                  attempt: t.attempt,
                  acceptedAt: t.acceptedAt,
                };
              }
              if (req !== undefined) {
                if (op === "acquire")
                  attempts.set(key, [
                    ...tried,
                    { attempt: req.attempt, acceptedAt: req.acceptedAt },
                  ]);
                acquiring.push({ req, fiber: yield* Effect.forkChild(slots.acquire(req)) });
                steps.push(`${op} ${id(req)} accepted ${req.acceptedAt}`);
              }
            } else if (op === "release" || op === "late release") {
              const key = pick(KEYS);
              const held = before.get(key);
              const earlier = (attempts.get(key) ?? [])
                .map((t) => t.attempt)
                .filter((a) => a !== held?.attempt);
              const attempt =
                op === "release" ? held?.attempt : earlier.length > 0 ? pick(earlier) : undefined;
              if (attempt !== undefined) {
                if (op === "release") {
                  mayFree.add(id({ key, attempt }));
                  released = id({ key, attempt });
                  releasedAttempts.add(id({ key, attempt }));
                }
                yield* slots.release(key, attempt);
                steps.push(`${op} ${key}#${attempt}`);
                saw(op);
              }
            } else if (op === "time") {
              yield* TestClock.adjust(pick([0.25, 1, 10, 30, 60]) * MIN);
              steps.push("time");
            } else if (op === "reconcile" || op === "round later") {
              // A lease kept is asked again RETRY_MS on: a round then counts its next failure.
              if (op === "round later") yield* TestClock.adjust(JobSlots.RETRY_MS);
              reconciling.push(yield* Effect.forkChild(slots.reconcile));
              steps.push(op);
            } else if (op === "answer") {
              const open = [...fake.calls, ...fake.confirms].filter(
                (c) => !Deferred.isDoneUnsafe(c.reply),
              );
              if (open.length > 0) {
                const call = pick(open);
                const reply = pick(["stopped", "running", "throws", "hangs"] as const);
                if (reply === "stopped") mayFree.add(id(call));
                const current = storage.snapshot().get(call.key);
                if (current?.attempt !== call.attempt || current.ceiling !== call.ceiling)
                  saw("answer about a lease gone");
                yield* fake.settle(call, reply);
                steps.push(
                  `answer ${fake.confirms.includes(call) ? "confirm" : "reconcile"} ${id(call)} ${reply}`,
                );
              }
            } else {
              for (const f of reconciling) yield* Fiber.interrupt(f);
              for (const a of acquiring) yield* Fiber.interrupt(a.fiber);
              reconciling = [];
              acquiring = [];
              slots = yield* JobSlots.make(storage, fake.runner, limits);
              steps.push("rebuild");
              saw("rebuild");
            }
            yield* settleDown;
            // What each finished acquire got, checked against what came before it.
            const still: typeof acquiring = [];
            for (const a of acquiring) {
              const done = a.fiber.pollUnsafe();
              if (done === undefined) {
                still.push(a);
                continue;
              }
              if (done._tag !== "Success") continue;
              const got = done.value;
              const { req } = a;
              steps.push(`  ${id(req)} -> ${got._tag}`);
              saw(got._tag === "AtCapacity" ? `AtCapacity ${got.scope}` : got._tag);
              if (got._tag === "Acquired") {
                const mine = granted.get(req.key) ?? new Set<number>();
                if ([...mine].some((g) => g > req.attempt))
                  fail(`${id(req)} granted after a later attempt`);
                if (releasedAttempts.has(id(req)))
                  fail(`${id(req)} granted again after its release`);
                if ((yield* Clock.currentTimeMillis) - req.acceptedAt > Slots.ACQUIRE_WITHIN_MS)
                  fail(`${id(req)} granted stale`);
                mine.add(req.attempt);
                granted.set(req.key, mine);
              }
            }
            acquiring = still;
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
                fail(`${id(lease)} freed or replaced by nothing`);
              if (!same)
                saw(abandoned ? "freed: abandoned" : kept !== undefined ? "replaced" : "freed");
              if (same && kept.failures < lease.failures) fail(`${id(lease)} lost a failure`);
              if (same && kept.failures > lease.failures + 1) fail(`${id(lease)} counted twice`);
              if (same && kept.failures >= Slots.FAILURES_MAX)
                fail(`${id(lease)} kept past FAILURES_MAX`);
            }
            for (const call of fake.calls) {
              if (call.askedAt < call.ceiling + Slots.GRACE_MS)
                fail(`asked about ${id(call)} before due`);
            }
            const later = yield* Clock.currentTimeMillis;
            const waiting = fake.calls.filter(
              (c) =>
                !c.gone &&
                !Deferred.isDoneUnsafe(c.reply) &&
                c.askedAt + JobSlots.ANSWER_WITHIN_MS > later,
            );
            if (waiting.length > JobSlots.ASKED_AT_ONCE * Math.max(1, reconciling.length))
              fail("asked too many at once");
            if (waiting.length === JobSlots.ASKED_AT_ONCE) saw("asked at once: the bound");
            for (const f of reconciling) {
              const done = f.pollUnsafe();
              if (done !== undefined && done._tag === "Success") {
                for (const ab of done.value.abandoned) {
                  if (!fake.destroyed.some((d) => d.key === ab.key) && ab.destroyed)
                    fail(`${ab.key} reported destroyed`);
                }
                saw("report");
              }
            }
          }
          for (const f of reconciling) yield* Fiber.interrupt(f);
          for (const a of acquiring) yield* Fiber.interrupt(a.fiber);
        }
        for (const what of [
          "Acquired",
          "Held",
          "Busy",
          "Superseded",
          "Stale",
          "replaced",
          "AtCapacity installation",
          "AtCapacity total",
          "freed",
          "answer about a lease gone",
          "late release",
          "rebuild",
          "report",
        ]) {
          expect(reached.get(what) ?? 0, what).toBeGreaterThan(2);
        }
        // Three failed rounds in a row are rarer here; the rule tests take them one by one.
        for (const what of ["freed: abandoned", "destroyed"])
          expect(reached.get(what) ?? 0, what).toBeGreaterThan(0);
      }),
    180_000,
  );
});
