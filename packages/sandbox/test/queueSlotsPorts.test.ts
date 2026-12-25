// The runner's `deliver` port over the queue and its slots port over RPC to the slots object,
// against fakes and the slots' own logic: what each answers, that a failure is never read as a
// refusal, and what the runner and the slots do next; and, over the real runner and slots, that
// each path that ends a job's record releases its lease and leaves nothing owed.
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import * as DP from "../src/deliverPort.ts";
import * as JR from "../src/JobRunner.ts";
import * as JobSlots from "../src/JobSlots.ts";
import * as J from "../src/job.ts";
import * as R from "../src/runner.ts";
import * as S from "../src/sender.ts";
import * as Slots from "../src/slots.ts";
import * as SP from "../src/slotsPort.ts";
import { harness, requestOf, settle } from "../src/testing.ts";

const MESSAGE: S.Message = {
  who: { requesterTag: "review", installationId: 7, repoId: 42, requesterId: "w1" },
  attempt: 1,
};

/** A queue that takes each send as `answer` says, recording each body and its options. */
const fakeQueue = (answer: (n: number) => Effect.Effect<void, unknown>) => {
  const sent: Array<string> = [];
  const options: Array<unknown> = [];
  const queue: DP.Queue = {
    send: (body, o) =>
      Effect.suspend(() => {
        sent.push(body);
        options.push(o);
        return answer(sent.length);
      }),
  };
  return { queue, sent, options };
};

describe("the runner's deliver", () => {
  it.effect(
    "puts the message on the queue as its text; a failure is unknown, never a refusal",
    () =>
      Effect.gen(function* () {
        const ok = fakeQueue(() => Effect.void);
        expect(yield* DP.make(ok.queue)(MESSAGE)).toEqual(JR.Did());
        expect(ok.sent).toEqual([S.encode(MESSAGE)]);
        expect(ok.options).toEqual([{ contentType: "text" }]);
        for (const answer of [Effect.fail("lost"), Effect.die("gone")]) {
          const failed = fakeQueue(() => answer);
          expect(yield* DP.make(failed.queue)(MESSAGE)).toEqual(JR.Unknown);
        }
        const throwing: DP.Queue = {
          send: () => {
            throw new Error("the binding threw");
          },
        };
        expect(yield* DP.make(throwing)(MESSAGE)).toEqual(JR.Unknown);
      }),
  );

  it.effect(
    "after an unknown send, the runner sends the same message again, which the queue takes",
    () =>
      Effect.gen(function* () {
        const h = harness();
        // The first send's answer is lost; the queue may hold it.
        const q = fakeQueue((n) => (n === 1 ? Effect.fail("the answer was lost") : Effect.void));
        const runner = yield* JR.make(h.storage, h.alarm, {
          ...h.ports,
          deliver: DP.make(q.queue),
        });
        yield* runner.start(requestOf("review"));
        const caller = { attempt: 1, run: 1 };
        yield* runner.spec(caller);
        yield* runner.done(caller);
        yield* runner.settled;
        expect(q.sent).toHaveLength(1);
        // Still owed: on the runner's next round it is sent again.
        expect(h.s.owed.map((o) => o.command._tag)).toContain("Deliver");
        for (let i = 0; i < 20 && q.sent.length < 2; i++) {
          yield* TestClock.adjust(R.TICK_MS);
          yield* runner.alarm;
          yield* runner.settled;
        }
        expect(q.sent).toHaveLength(2);
        expect(q.sent[1]).toBe(q.sent[0]);
        expect(S.decode(q.sent[0] ?? "")).toEqual(S.messageOf(h.s.job as R.Job));
        expect(h.s.owed.map((o) => o.command._tag)).not.toContain("Deliver");
      }),
  );
});

/** A job the object holds, at `attempt`. */
const jobOf = (attempt = 1): R.Job =>
  ({ request: requestOf("rebase"), attempt }) as unknown as R.Job;

/** The object's key row, in memory. */
const keyRow = (initial?: string) => {
  let key = initial;
  const row: SP.KeyRow = {
    get: Effect.sync(() => key),
    put: (k) =>
      Effect.sync(() => {
        key = k;
      }),
  };
  return { row, value: () => key };
};

/** One slots object over `shape`, its calls by name. */
const namespaceOf = (shape: ReturnType<SP.SlotsNamespace["getByName"]>) => {
  const asked: Array<string> = [];
  const slots: SP.SlotsNamespace = {
    getByName: (name) => {
      asked.push(name);
      return shape;
    },
  };
  return { slots, asked };
};

const KEY = J.keyOf(requestOf("rebase"));

describe("the runner's slots", () => {
  it.effect(
    "acquire for the runner's key and installation, its key written first, and read every answer by name",
    () =>
      Effect.gen(function* () {
        const requests: Array<Slots.AcquireRequest> = [];
        const answering = (tag: JobSlots.Acquire["_tag"]) =>
          namespaceOf({
            acquire: (req) =>
              Effect.sync(() => {
                requests.push(req);
                return { _tag: tag } as JobSlots.Acquire;
              }),
            release: () => Effect.succeed(true),
          });
        const granted = answering("Acquired");
        const key = keyRow();
        const port = SP.make({ slots: granted.slots, job: Effect.succeed(jobOf()), key: key.row });
        expect(yield* port.acquire(1, 1000)).toEqual(JR.Did());
        expect(granted.asked).toEqual(["global"]);
        expect(requests).toEqual([
          {
            key: yield* KEY,
            installationId: requestOf("rebase").installationId,
            attempt: 1,
            acceptedAt: 1000,
          },
        ]);
        expect(key.value()).toBe(yield* KEY);
        for (const [tag, answer] of [
          ["Held", JR.Did()],
          ["AtCapacity", JR.DidNot()],
          ["Busy", JR.DidNot()],
          ["Superseded", JR.DidNot()],
          ["Stale", JR.DidNot()],
          ["KeyReused", JR.Unknown],
        ] as const) {
          const n = answering(tag);
          const port = SP.make({ slots: n.slots, job: Effect.succeed(jobOf()), key: keyRow().row });
          expect(yield* port.acquire(1, 1000), tag).toEqual(answer);
        }
      }),
  );

  it.effect(
    "know nothing of a call that failed, or of an acquire with no job: the lease may have been granted",
    () =>
      Effect.gen(function* () {
        const failing = namespaceOf({
          acquire: () => Effect.die("the call was lost"),
          release: () => Effect.die("the call was lost"),
        });
        const port = SP.make({
          slots: failing.slots,
          job: Effect.succeed(jobOf()),
          key: keyRow().row,
        });
        expect(yield* port.acquire(1, 1000)).toEqual(JR.Unknown);
        expect(yield* port.release(1, 1000)).toEqual(JR.Unknown);
        const unreachable: SP.SlotsNamespace = {
          getByName: () => {
            throw new Error("no stub");
          },
        };
        const stubless = SP.make({
          slots: unreachable,
          job: Effect.succeed(jobOf()),
          key: keyRow().row,
        });
        expect(yield* stubless.acquire(1, 1000)).toEqual(JR.Unknown);
        const none = namespaceOf({
          acquire: () => Effect.die("not asked"),
          release: () => Effect.die("not asked"),
        });
        const key = keyRow();
        const jobless = SP.make({
          slots: none.slots,
          job: Effect.succeed(undefined),
          key: key.row,
        });
        expect(yield* jobless.acquire(1, 1000)).toEqual(JR.Unknown);
        expect([none.asked, key.value()]).toEqual([[], undefined]);
      }),
  );

  it.effect(
    "release the attempt named, by the key in the object's row, with no job held; no key, nothing to release",
    () =>
      Effect.gen(function* () {
        const key = yield* KEY;
        for (const held of [true, false]) {
          const released: Array<unknown> = [];
          const n = namespaceOf({
            acquire: () => Effect.die("not asked"),
            release: (...args) =>
              Effect.sync(() => {
                released.push(args);
                return held;
              }),
          });
          // The job's record is gone, or at a later attempt: the attempt named is the one released.
          for (const job of [undefined, jobOf(2)]) {
            released.length = 0;
            const port = SP.make({
              slots: n.slots,
              job: Effect.succeed(job),
              key: keyRow(key).row,
            });
            expect(yield* port.release(1, 1000)).toEqual(JR.Did());
            expect(released).toEqual([[key, 1, 1000]]);
          }
        }
        const never = namespaceOf({
          acquire: () => Effect.die("not asked"),
          release: () => Effect.die("not asked"),
        });
        const port = SP.make({
          slots: never.slots,
          job: Effect.succeed(jobOf()),
          key: keyRow().row,
        });
        expect(yield* port.release(1, 1000)).toEqual(JR.Did());
        expect(never.asked).toEqual([]);
      }),
  );

  it.effect(
    "over the slots' own logic: a lost answer asked again is the lease held; one never released is the slots' to end",
    () =>
      Effect.gen(function* () {
        const storage = JobSlots.memoryStorage();
        const destroyed: Array<number> = [];
        const runner: JobSlots.Runner = {
          reconcile: (lease) =>
            Effect.sync(() => {
              destroyed.push(lease.attempt);
              return "stopped" as const;
            }),
          confirm: () => Effect.succeed("stopped" as const),
          destroy: (lease) => Effect.sync(() => void destroyed.push(lease.attempt)),
        };
        const slots = yield* JobSlots.make(storage, runner);
        let lose = true;
        const n = namespaceOf({
          // The first acquire is made, and its answer lost.
          acquire: (req) =>
            Effect.flatMap(slots.acquire(req), (got) => {
              if (!lose) return Effect.succeed(got);
              lose = false;
              return Effect.die("the answer was lost");
            }),
          release: slots.release,
        });
        const port = SP.make({ slots: n.slots, job: Effect.succeed(jobOf()), key: keyRow().row });
        const acceptedAt = yield* Clock.currentTimeMillis;
        expect(yield* port.acquire(1, acceptedAt)).toEqual(JR.Unknown);
        // Asked again as the runner asks, past the acquire window: still the lease it holds.
        yield* TestClock.adjust(Slots.ACQUIRE_WITHIN_MS + 1);
        expect(yield* port.acquire(1, acceptedAt)).toEqual(JR.Did());
        expect([...(yield* storage.all).values()].map((l) => l.attempt)).toEqual([1]);
        // Never released: past its ceiling and grace, the slots ask the runner, and free it.
        yield* TestClock.adjust(Slots.JOB_CEILING_MS + Slots.GRACE_MS);
        const report = yield* slots.reconcile;
        expect(report.released).toEqual([yield* KEY]);
        expect(destroyed).toEqual([1]);
        expect((yield* storage.all).size).toBe(0);
      }),
  );
});

/** The slots' runner: every container stopped. */
const STOPPED: JobSlots.Runner = {
  reconcile: () => Effect.succeed("stopped" as const),
  confirm: () => Effect.succeed("stopped" as const),
  destroy: () => Effect.void,
};

/**
 * The real runner over memory, its slots port over the real slots: each acquire's answer lost
 * where `lose` says, `readPr` as given, the slots' limits as given. Each release's answer recorded.
 */
const world = (o: {
  readonly lose?: boolean;
  readonly readPr?: JR.GitHub["readPr"];
  readonly limits?: Slots.Limits;
}) =>
  Effect.gen(function* () {
    const h = harness();
    const storage = JobSlots.memoryStorage();
    const slots = yield* JobSlots.make(storage, STOPPED, o.limits);
    const released: Array<boolean> = [];
    const n = namespaceOf({
      acquire: (req) =>
        Effect.flatMap(slots.acquire(req), (got) =>
          o.lose === true ? Effect.die("the answer was lost") : Effect.succeed(got),
        ),
      release: (key, attempt, acceptedAt) =>
        Effect.tap(slots.release(key, attempt, acceptedAt), (r) =>
          Effect.sync(() => released.push(r)),
        ),
    });
    const port = SP.make({ slots: n.slots, job: h.storage.job, key: keyRow().row });
    const runner = yield* JR.make(h.storage, h.alarm, {
      ...h.ports,
      slots: port,
      github: { ...h.ports.github, ...(o.readPr === undefined ? {} : { readPr: o.readPr }) },
    });
    /** The runner's rounds, until nothing is owed. */
    const drain = Effect.gen(function* () {
      for (let i = 0; i < 80 && h.s.owed.length > 0; i++) {
        yield* TestClock.adjust(R.TICK_MS);
        yield* runner.alarm;
        yield* runner.settled;
      }
    });
    return { h, slots, storage, runner, released, drain };
  });

describe("the runner's slots, over the real runner and slots", () => {
  it.effect("a start refused as GitHub does not answer releases its lease, and owes nothing", () =>
    Effect.gen(function* () {
      const w = yield* world({ readPr: () => Effect.succeed(JR.Unknown) });
      expect(yield* w.runner.start(requestOf("review"))).toEqual({
        _tag: "Refused",
        reason: "GitHubUnavailable",
      });
      yield* w.runner.settled;
      yield* w.drain;
      expect(w.h.s.job).toBeUndefined();
      expect(w.released).toContain(true);
      expect((yield* w.storage.all).size).toBe(0);
      expect(w.h.s.owed).toEqual([]);
    }),
  );

  it.effect(
    "a start gone stale, its lease granted and every answer lost, releases it, and owes nothing",
    () =>
      Effect.gen(function* () {
        const w = yield* world({ lose: true });
        // The request's digest is the platform's work, not a fiber's: a start is taken only once it
        // resolves, however many turns that is. Deferred here, so the test waits for it every time.
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        const slow = vi.spyOn(crypto.subtle, "digest").mockImplementation(async (a, d) => {
          await new Promise((r) => setTimeout(r, 5));
          return digest(a, d);
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => slow.mockRestore()));
        yield* Effect.forkChild(w.runner.start(requestOf("review")));
        // Taken: its record written, and its acquire asked by the drain that follows.
        for (let i = 0; i < 1_000 && w.h.s.job === undefined; i++)
          yield* Effect.promise(() => new Promise((r) => setTimeout(r, 1)));
        yield* settle;
        yield* w.runner.settled;
        expect((yield* w.storage.all).size).toBe(1);
        yield* TestClock.adjust(R.STALE_MS);
        yield* w.runner.alarm;
        yield* w.runner.settled;
        yield* w.drain;
        expect(w.h.s.job).toBeUndefined();
        expect(w.released).toContain(true);
        expect((yield* w.storage.all).size).toBe(0);
        expect(w.h.s.owed).toEqual([]);
      }),
  );

  it.effect("a start at capacity is released, fenced, and owes nothing", () =>
    Effect.gen(function* () {
      const w = yield* world({ limits: { perInstallation: 1, total: 64 } });
      const now = yield* Clock.currentTimeMillis;
      const other = { key: "another job's key", installationId: 7, attempt: 1, acceptedAt: now };
      expect((yield* w.slots.acquire(other))._tag).toBe("Acquired");
      expect(yield* w.runner.start(requestOf("review"))).toEqual({
        _tag: "Refused",
        reason: "AtCapacity",
      });
      yield* w.runner.settled;
      yield* w.drain;
      expect(w.released).toEqual([false]);
      expect([...(yield* w.storage.all).keys()]).toEqual([other.key]);
      expect([...(yield* w.storage.fences).keys()]).toEqual([yield* J.keyOf(requestOf("review"))]);
      expect(w.h.s.owed).toEqual([]);
    }),
  );

  it.effect("a finished job purged a week on releases again, and owes nothing", () =>
    Effect.gen(function* () {
      const w = yield* world({});
      yield* w.runner.start(requestOf("review"));
      const caller = { attempt: 1, run: 1 };
      yield* w.runner.spec(caller);
      yield* w.runner.done(caller);
      yield* w.runner.settled;
      yield* w.runner.ack(1);
      yield* w.drain;
      expect(w.h.s.job?.phase._tag).toBe("Delivered");
      expect(w.h.s.owed).toEqual([]);
      expect((yield* w.storage.all).size).toBe(0);
      const before = w.released.length;
      yield* TestClock.adjust(R.PURGE_AFTER_MS);
      yield* w.runner.alarm;
      yield* w.runner.settled;
      yield* w.drain;
      expect(w.h.s.job).toBeUndefined();
      expect(w.released.length).toBeGreaterThan(before);
      expect(w.h.s.owed).toEqual([]);
    }),
  );
});
