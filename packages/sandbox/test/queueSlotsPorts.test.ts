// The runner's `deliver` port over the queue and its slots port over RPC to the slots object,
// against fakes and the slots' own logic: what each answers, that a failure is never read as a
// refusal, and what the runner and the slots do next.
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import * as DP from "../src/deliverPort.ts";
import * as JR from "../src/JobRunner.ts";
import * as JobSlots from "../src/JobSlots.ts";
import * as J from "../src/job.ts";
import * as R from "../src/runner.ts";
import * as S from "../src/sender.ts";
import * as Slots from "../src/slots.ts";
import * as SP from "../src/slotsPort.ts";
import { harness, requestOf } from "../src/testing.ts";

const MESSAGE: S.Message = {
  who: { requesterTag: "review", installationId: 7, repoId: 42, requesterId: "w1" },
  attempt: 1,
};

/** A queue that takes each send as `answer` says, recording each body offered. */
const fakeQueue = (answer: (n: number) => Effect.Effect<void, unknown>) => {
  const sent: Array<string> = [];
  const queue: DP.Queue = {
    send: (body) => Effect.suspend(() => (sent.push(body), answer(sent.length))),
  };
  return { queue, sent };
};

describe("the runner's deliver", () => {
  it.effect(
    "puts the message on the queue as its bytes; a failure is unknown, never a refusal",
    () =>
      Effect.gen(function* () {
        const ok = fakeQueue(() => Effect.void);
        expect(yield* DP.make(ok.queue)(MESSAGE)).toEqual(JR.Did());
        expect(ok.sent).toEqual([S.encode(MESSAGE)]);
        for (const answer of [Effect.fail("lost"), Effect.die("gone")]) {
          const failed = fakeQueue(() => answer);
          expect(yield* DP.make(failed.queue)(MESSAGE)).toEqual(JR.Unknown);
        }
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

/** A job the object holds. */
const jobOf = (): R.Job => ({ request: requestOf("rebase"), attempt: 1 }) as unknown as R.Job;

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

describe("the runner's slots", () => {
  it.effect("acquire for the runner's key and installation, and read the slots' answer", () =>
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
      const port = SP.make({ slots: granted.slots, job: Effect.succeed(jobOf()) });
      expect(yield* port.acquire(1, 1000)).toEqual(JR.Did());
      expect(granted.asked).toEqual(["global"]);
      expect(requests).toEqual([
        {
          key: yield* J.keyOf(requestOf("rebase")),
          installationId: requestOf("rebase").installationId,
          attempt: 1,
          acceptedAt: 1000,
        },
      ]);
      for (const [tag, answer] of [
        ["Held", JR.Did()],
        ["Busy", JR.DidNot()],
        ["Superseded", JR.DidNot()],
        ["Stale", JR.DidNot()],
      ] as const) {
        const n = answering(tag);
        expect(
          yield* SP.make({ slots: n.slots, job: Effect.succeed(jobOf()) }).acquire(1, 1000),
          tag,
        ).toEqual(answer);
      }
    }),
  );

  it.effect(
    "know nothing of a call that failed, or of no job: the lease may have been granted",
    () =>
      Effect.gen(function* () {
        const failing = namespaceOf({
          acquire: () => Effect.die("the call was lost"),
          release: () => Effect.die("the call was lost"),
        });
        const port = SP.make({ slots: failing.slots, job: Effect.succeed(jobOf()) });
        expect(yield* port.acquire(1, 1000)).toEqual(JR.Unknown);
        expect(yield* port.release(1, 1000)).toEqual(JR.Unknown);
        const unreachable: SP.SlotsNamespace = {
          getByName: () => {
            throw new Error("no stub");
          },
        };
        expect(
          yield* SP.make({ slots: unreachable, job: Effect.succeed(jobOf()) }).acquire(1, 1000),
        ).toEqual(JR.Unknown);
        const none = namespaceOf({
          acquire: () => Effect.die("not asked"),
          release: () => Effect.die("not asked"),
        });
        expect(
          yield* SP.make({ slots: none.slots, job: Effect.succeed(undefined) }).acquire(1, 1000),
        ).toEqual(JR.Unknown);
        expect(none.asked).toEqual([]);
      }),
  );

  it.effect("release the attempt, with its acceptance, whether it held the lease or not", () =>
    Effect.gen(function* () {
      const key = yield* J.keyOf(requestOf("rebase"));
      for (const held of [true, false]) {
        const released: Array<unknown> = [];
        const n = namespaceOf({
          acquire: () => Effect.die("not asked"),
          release: (...args) => Effect.sync(() => (released.push(args), held)),
        });
        expect(
          yield* SP.make({ slots: n.slots, job: Effect.succeed(jobOf()) }).release(1, 1000),
        ).toEqual(JR.Did());
        expect(released).toEqual([[key, 1, 1000]]);
      }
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
            Effect.sync(() => (destroyed.push(lease.attempt), "stopped" as const)),
          confirm: () => Effect.succeed("stopped" as const),
          destroy: (lease) => Effect.sync(() => void destroyed.push(lease.attempt)),
        };
        const slots = yield* JobSlots.make(storage, runner);
        let lose = true;
        const n = namespaceOf({
          // The first acquire is made, and its answer lost.
          acquire: (req) =>
            Effect.flatMap(slots.acquire(req), (got) =>
              lose ? ((lose = false), Effect.die("the answer was lost")) : Effect.succeed(got),
            ),
          release: slots.release,
        });
        const port = SP.make({ slots: n.slots, job: Effect.succeed(jobOf()) });
        const acceptedAt = yield* Clock.currentTimeMillis;
        expect(yield* port.acquire(1, acceptedAt)).toEqual(JR.Unknown);
        // Asked again as the runner asks, the same attempt and acceptance: the lease it holds.
        expect(yield* port.acquire(1, acceptedAt)).toEqual(JR.Did());
        expect([...(yield* storage.all).values()].map((l) => l.attempt)).toEqual([1]);
        // Never released: past its ceiling and grace, the slots ask the runner, and free it.
        yield* TestClock.adjust(Slots.JOB_CEILING_MS + Slots.GRACE_MS);
        const report = yield* slots.reconcile;
        expect(report.released).toEqual([yield* J.keyOf(requestOf("rebase"))]);
        expect(destroyed).toEqual([1]);
        expect((yield* storage.all).size).toBe(0);
      }),
  );
});
