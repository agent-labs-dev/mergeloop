// What the runner sends when an attempt's result is told, and how a far side that keeps to it takes
// the result: the message names who asked and the attempt, nothing else; the far side reads the
// result (`JobRunner.result`), takes it and acks; a result gone is dropped. Until the ack, the runner
// sends again on its backoff, a failed send included, until its telling time ends.
//
// On purpose unlike the Rust: there the executor's caller had the job's result in hand as the job
// ended, in one process, with nothing sent and nothing acked.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import * as D from "../src/delivered.ts";
import * as JR from "../src/JobRunner.ts";
import * as J from "../src/job.ts";
import * as R from "../src/runner.ts";
import * as S from "../src/sender.ts";
import { harness } from "./support/custodyHarness.ts";
import { requestOf } from "./support/request.ts";

const caller = { attempt: 1, run: 1 };

/** A review's runner, its sends onto `queue` (or failed while `failing`), run to its told result. */
const told = Effect.gen(function* () {
  const h = harness();
  const queue: Array<string> = [];
  const sending = { failing: false, sends: 0 };
  const runner = yield* JR.make(h.storage, h.alarm, {
    ...h.ports,
    deliver: (m) =>
      Effect.sync(() => {
        sending.sends++;
        if (sending.failing) return JR.DidNot();
        queue.push(S.encode(m));
        return JR.Did();
      }),
  });
  yield* runner.start(requestOf("review"));
  yield* runner.spec(caller);
  yield* runner.done(caller);
  yield* runner.settled;
  return { h, runner, queue, sending };
});

/**
 * The far side, as it must do: each message read back, the result read by its asker and attempt,
 * taken and acked; gone, dropped; none, left. What it took, and what it dropped.
 */
const farSide = (runner: Effect.Success<ReturnType<typeof JR.make>>) => {
  const taken: Array<D.Delivered> = [];
  const dropped: Array<string> = [];
  const take = (queue: Array<string>) =>
    Effect.gen(function* () {
      for (const text of queue.splice(0)) {
        const m = S.decode(text);
        if (m === undefined) {
          dropped.push(text);
          continue;
        }
        const r = yield* runner.result(m.attempt);
        if (r._tag === "Delivered") {
          taken.push(r.delivered);
          yield* runner.ack(m.attempt);
        } else dropped.push(`${r._tag} ${m.attempt}`);
      }
    });
  return { take, taken, dropped };
};

/** To the job's next send, by its own alarm. */
const nextSend = (
  h: ReturnType<typeof harness>,
  runner: Effect.Success<ReturnType<typeof JR.make>>,
) =>
  Effect.gen(function* () {
    const p = (h.s.job as R.Job).phase;
    if (p._tag !== "Notifying") throw new Error(p._tag);
    yield* TestClock.setTime(p.nextNotifyAt);
    yield* runner.alarm;
    yield* runner.settled;
  });

describe("the message an attempt's result is told by", () => {
  it.effect("names who asked and the attempt, nothing else; the far side reads it and acks", () =>
    Effect.gen(function* () {
      const { h, runner, queue } = yield* told;
      const job = h.s.job as R.Job;
      expect(queue).toEqual([
        JSON.stringify({
          who: {
            requesterTag: job.request.requesterTag,
            installationId: job.request.installationId,
            repoId: job.request.repoId,
            requesterId: job.request.requesterId,
          },
          attempt: 1,
        }),
      ]);
      const far = farSide(runner);
      yield* far.take(queue);
      expect(far.taken).toEqual([yield* runner.delivery(1)]);
      expect(h.s.job?.phase._tag).toBe("Delivered");
      // Acked: never sent again.
      yield* TestClock.adjust(R.NOTIFY_FOR_MS);
      yield* runner.alarm;
      yield* runner.settled;
      expect(queue).toEqual([]);
    }),
  );

  it.effect("is sent again on its backoff until acked, a failed send tried again the same", () =>
    Effect.gen(function* () {
      const { h, runner, queue, sending } = yield* told;
      const first = queue[0];
      // The far side away: sent again, the same message.
      yield* nextSend(h, runner);
      expect(queue).toEqual([first, first]);
      // A send that fails is tried again at the next.
      sending.failing = true;
      yield* nextSend(h, runner);
      expect([queue.length, sending.sends]).toEqual([2, 3]);
      sending.failing = false;
      yield* nextSend(h, runner);
      expect(queue).toEqual([first, first, first]);
      // Taken once, acked; the copies after it are read again and acked again, changing nothing.
      const far = farSide(runner);
      yield* far.take(queue);
      expect(far.taken.length).toBe(3);
      expect(new Set(far.taken.map((d) => JSON.stringify(d))).size).toBe(1);
      expect(h.s.job?.phase._tag).toBe("Delivered");
    }),
  );

  it.effect("is dropped by the far side once the result is gone, and not sent past its time", () =>
    Effect.gen(function* () {
      const { h, runner, queue, sending } = yield* told;
      const far = farSide(runner);
      // Never taken: past the telling time, undeliverable, no more sends.
      yield* TestClock.adjust(R.NOTIFY_FOR_MS);
      yield* runner.alarm;
      yield* runner.settled;
      expect(h.s.job?.phase._tag).toBe("Undeliverable");
      const sends = sending.sends;
      yield* TestClock.adjust(R.PURGE_AFTER_MS);
      yield* runner.alarm;
      yield* runner.settled;
      // Purged: a late message is read as gone, and dropped unacked; nothing more was sent.
      expect(h.s.job).toBeUndefined();
      expect(sending.sends).toBe(sends);
      yield* far.take(queue.slice(0, 1));
      expect([far.taken, far.dropped]).toEqual([[], ["Gone 1"]]);
    }),
  );

  it.effect("gives up the telling at its end on a failed send, without waiting for the alarm", () =>
    Effect.gen(function* () {
      const h = harness();
      // The first send is taken; the one sent a second before the telling's end fails after it.
      let sends = 0;
      const runner = yield* JR.make(h.storage, h.alarm, {
        ...h.ports,
        deliver: () =>
          ++sends === 1
            ? Effect.succeed(JR.Did())
            : Effect.as(TestClock.adjust(2_000), JR.DidNot()),
      });
      yield* runner.start(requestOf("review"));
      yield* runner.spec({ attempt: 1, run: 1 });
      yield* runner.done({ attempt: 1, run: 1 });
      yield* runner.settled;
      expect(h.s.job?.phase._tag).toBe("Notifying");
      yield* TestClock.adjust(R.NOTIFY_FOR_MS - 1_000);
      yield* runner.alarm;
      yield* runner.settled;
      // The failed send is the step that finds the time over: undeliverable then, its lease let
      // go, before any alarm after it.
      expect(sends).toBe(2);
      expect(h.s.job?.phase._tag).toBe("Undeliverable");
    }),
  );

  it("reads back the who of every request that can be started, and of no other", () => {
    const at = (who: Partial<S.Who>) => ({ ...requestOf("review"), ...who });
    for (const who of [
      { installationId: 1, repoId: 1 },
      { requesterTag: "t".repeat(J.TAG_MAX), requesterId: "i".repeat(J.TAG_MAX) },
      { requesterTag: "ü", requesterId: "漢" },
    ]) {
      const request = at(who);
      expect(J.decodeRequest(request)._tag, JSON.stringify(who)).toBe("Request");
      const m: S.Message = { who: D.whoOf(request), attempt: 1 };
      expect(S.decode(S.encode(m)), JSON.stringify(who)).toEqual(m);
    }
    for (const who of [
      { installationId: 0 },
      { repoId: 0 },
      { repoId: 1.5 },
      { requesterTag: "" },
      { requesterId: "a\u0000b" },
      { requesterTag: "t".repeat(J.TAG_MAX + 1) },
    ]) {
      const request = at(who as Partial<S.Who>);
      expect(J.decodeRequest(request)._tag, JSON.stringify(who)).toBe("Invalid");
      const m = { who: { ...D.whoOf(requestOf("review")), ...who }, attempt: 1 };
      expect(S.decode(JSON.stringify(m)), JSON.stringify(who)).toBeUndefined();
    }
    const who = D.whoOf(requestOf("review"));
    expect(
      S.decode(JSON.stringify({ who: { ...who, requesterId: 7 }, attempt: 1 })),
    ).toBeUndefined();
  });

  it("reads back exactly what was sent, and nothing else", () => {
    const m: S.Message = {
      who: { requesterTag: "queue", installationId: 7, repoId: 42, requesterId: "w1" },
      attempt: 3,
    };
    expect(S.decode(S.encode(m))).toEqual(m);
    const who = { requesterTag: "queue", installationId: 7, repoId: 42, requesterId: "w1" };
    for (const bad of [
      "not json",
      "[]",
      "null",
      JSON.stringify({ who }),
      JSON.stringify({ who, attempt: 1, result: "o" }),
      JSON.stringify({ who: { ...who, extra: 1 }, attempt: 1 }),
      JSON.stringify({ who: { ...who, repoId: "42" }, attempt: 1 }),
      JSON.stringify({ who: { ...who, requesterTag: 1 }, attempt: 1 }),
      JSON.stringify({ who: { ...who, installationId: 0 }, attempt: 1 }),
      JSON.stringify({ who, attempt: 0 }),
      JSON.stringify({ who, attempt: 1.5 }),
      JSON.stringify({ who, attempt: "1" }),
    ])
      expect(S.decode(bad), bad).toBeUndefined();
  });
});
