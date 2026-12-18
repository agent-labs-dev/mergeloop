// The model proxy's job record as the runner keeps it: the proxy's own rules over one row beside
// the record, the attempt's, across an eviction, judged by the object's own clock; a row bounded
// by its rules, written only when a call changes it; and what the job's result carries of it,
// read once the attempt has ended, which then stands.
import { describe, expect, it } from "@effect/vitest";
import { Price } from "@mergeloop/core";
import {
  CAPS,
  DROPPED_MAX,
  decodeKept,
  EVENT_TEXT_MAX,
  EVENTS_KEPT,
  emptyKept,
  KEPT_BYTES_MAX,
  KeptUnreadable,
  keyShown,
  REFUSALS_MAX,
  rules,
  WAITING_MAX,
} from "@mergeloop/proxy";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { TestClock } from "effect/testing";
import * as D from "../src/delivered.ts";
import * as JR from "../src/JobRunner.ts";
import * as Meter from "../src/meter.ts";
import * as R from "../src/runner.ts";
import { harness } from "./support/custodyHarness.ts";
import { requestOf } from "./support/request.ts";

const caller = { attempt: 1, run: 1 };
const usage: Price.Usage = { ...Price.EMPTY_USAGE, input: 100, output: 40 };

/** An agent's job started, its JobBox running, the runner over it, and its row's writes counted. */
const startedWith = (task: "fix" | "review") =>
  Effect.gen(function* () {
    const h = harness();
    const writes = { n: 0 };
    const storage: JR.Storage = {
      ...h.storage,
      putMeter: (row) =>
        Effect.andThen(
          Effect.sync(() => {
            writes.n++;
          }),
          h.storage.putMeter(row),
        ),
    };
    const make = () => JR.make(storage, h.alarm, h.ports);
    const runner = yield* make();
    yield* runner.start(requestOf(task));
    // Its spec fetched: the run's deadline is its run's, not its boot's.
    yield* runner.spec(caller);
    return { h, runner, make, writes, storage };
  });
const started = startedWith("fix");

const admitted = (a: { readonly _tag: string }) => {
  if (a._tag !== "Admitted") throw new Error(a._tag);
  return a as { readonly _tag: "Admitted"; readonly id: number };
};

describe("the proxy's record, kept by the runner", () => {
  it.effect(
    "admits, settles and counts by the proxy's rules, its leases kept across an eviction",
    () =>
      Effect.gen(function* () {
        const { h, runner, make } = yield* started;
        const first = admitted(yield* runner.meter.admit(caller, "generation", "usd", 1));
        yield* runner.meter.settle(caller, first.id, 0.5, usage);
        yield* runner.meter.answered(caller, "model-response");
        admitted(yield* runner.meter.admit(caller, "generation", "usd", 2));
        // Another instance over the same rows; past the open call's lease, the next admit cuts it.
        const again = yield* make();
        yield* TestClock.adjust(CAPS.callMs);
        admitted(yield* again.meter.admit(caller, "generation", "usd", 1));
        const kept = Meter.keptFor(yield* h.storage.meter, 1);
        expect([kept.requests, kept.spent, kept.responses, kept.cut, kept.inFlight.size]).toEqual([
          3, 2.5, 1, 1, 1,
        ]);
        expect(kept.tokens).toEqual(usage);
      }),
  );

  it.effect(
    "refuses a call in another unit than the job's, and counts it as no provider's refusal",
    () =>
      Effect.gen(function* () {
        const { h, runner } = yield* started;
        yield* runner.meter.admit(caller, "generation", "usd", 1);
        expect(yield* runner.meter.admit(caller, "generation", "tokens", 1)).toEqual({
          _tag: "Capped",
          cap: "unit",
        });
        const kept = Meter.keptFor(yield* h.storage.meter, 1);
        expect([kept.unit, kept.requests, kept.refusals]).toEqual(["usd", 1, 0]);
      }),
  );

  it.effect("cuts a call at its reservation, and lets a waiting one go when it withdraws", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* started;
      const ids: Array<number> = [];
      for (let i = 0; i < CAPS.inFlight; i++)
        ids.push(admitted(yield* runner.meter.admit(caller, "generation", "usd", 1)).id);
      const waiting = yield* runner.meter.admit(caller, "generation", "usd", 1);
      if (waiting._tag !== "Wait") throw new Error(waiting._tag);
      yield* runner.meter.cut(caller, ids[0] ?? 0);
      // The waiter gone, a newcomer is not behind it: the room the cut made is the newcomer's.
      yield* runner.meter.withdraw(caller, waiting.ticket);
      admitted(yield* runner.meter.admit(caller, "generation", "usd", 1));
      const kept = Meter.keptFor(yield* h.storage.meter, 1);
      expect([kept.cut, kept.spent, kept.waiting.size]).toEqual([1, 1, 0]);
    }),
  );

  it.effect(
    "keeps the calls waiting in their order across an eviction, and lets only so many wait",
    () =>
      Effect.gen(function* () {
        const { runner, make } = yield* started;
        const ids: Array<number> = [];
        for (let i = 0; i < CAPS.inFlight; i++)
          ids.push(admitted(yield* runner.meter.admit(caller, "generation", "usd", 1)).id);
        const first = yield* runner.meter.admit(caller, "generation", "usd", 1);
        if (first._tag !== "Wait") throw new Error(first._tag);
        const again = yield* make();
        yield* again.meter.settle(caller, ids[0] ?? 0, 1, usage);
        // Room made: a newcomer still waits behind the call that waited first, which then goes.
        expect(yield* again.meter.admit(caller, "generation", "usd", 1)).toMatchObject({
          _tag: "Wait",
        });
        admitted(yield* again.meter.admit(caller, "generation", "usd", 1, first.ticket));
        // Past the calls let wait, a newcomer is refused at once, as one that waited its time out.
        for (let i = 1; i < WAITING_MAX; i++)
          expect((yield* again.meter.admit(caller, "generation", "usd", 1))._tag).toBe("Wait");
        expect(yield* again.meter.admit(caller, "generation", "usd", 1)).toEqual({
          _tag: "Capped",
          cap: "in-flight",
        });
      }),
  );

  it.effect("judges by the object's own clock: past the run's deadline, no call, and ended", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* started;
      expect(yield* runner.meter.ended(caller)).toBe(false);
      yield* TestClock.adjust(R.RUN_MS);
      expect(yield* runner.meter.ended(caller)).toBe(true);
      expect(yield* runner.meter.admit(caller, "generation", "usd", 1)).toEqual({ _tag: "Ended" });
      expect(yield* h.storage.meter).toBeUndefined();
    }),
  );

  it.effect(
    "changes nothing for another attempt, and writes nothing for a call that changes nothing",
    () =>
      Effect.gen(function* () {
        const { h, runner, writes } = yield* started;
        const other = { attempt: 2, run: 1 };
        expect(yield* runner.meter.admit(other, "generation", "usd", 1)).toEqual({ _tag: "Ended" });
        yield* runner.meter.answered(other, "refusal");
        yield* runner.meter.event(other, { kind: "proxy-cap", cap: "spend" });
        expect([yield* h.storage.meter, writes.n]).toEqual([undefined, 0]);
        expect(yield* runner.meter.ended({ attempt: 1, run: 2 })).toBe(true);
        const call = admitted(yield* runner.meter.admit(caller, "generation", "usd", 1));
        yield* runner.meter.settle(caller, call.id, 0.5, usage);
        const n = writes.n;
        yield* runner.meter.answered(caller, "other");
        yield* runner.meter.settle(caller, call.id, 0.5, usage);
        yield* runner.meter.cut(caller, call.id);
        yield* runner.meter.withdraw(caller, 99);
        expect(writes.n).toBe(n);
      }),
  );

  it.effect("writes nothing for a job never granted the proxy", () =>
    Effect.gen(function* () {
      const { h, runner, writes } = yield* started;
      const job = h.s.job as R.Job;
      h.s.job = { ...job, derived: { ...job.derived, agent: false } } as R.Job;
      expect(yield* runner.meter.admit(caller, "generation", "usd", 1)).toEqual({ _tag: "Ended" });
      yield* runner.meter.event(caller, { kind: "proxy-cap", cap: "spend" });
      expect(writes.n).toBe(0);
    }),
  );

  it.effect(
    "keeps a bounded few of the job's events, each text cut, and stops counting the rest",
    () =>
      Effect.gen(function* () {
        const { h, runner, writes } = yield* started;
        const long = "x".repeat(EVENT_TEXT_MAX * 4);
        const refusal = {
          kind: "proxy-refused",
          route: "r",
          at: long,
          why: long,
          cli: "c",
        } as const;
        for (let i = 0; i < EVENTS_KEPT + 3; i++) yield* runner.meter.event(caller, refusal);
        const kept = Meter.keptFor(yield* h.storage.meter, 1);
        expect([kept.events.length, kept.dropped]).toEqual([EVENTS_KEPT, 3]);
        expect(kept.events[0]).toMatchObject({ at: `${long.slice(0, EVENT_TEXT_MAX - 1)}…` });
        // At the count's end, an event changes nothing and writes nothing.
        yield* h.storage.putMeter(Meter.rowOf(1, { ...kept, dropped: DROPPED_MAX }));
        const n = writes.n;
        yield* runner.meter.event(caller, refusal);
        expect(writes.n).toBe(n);
      }),
  );

  it("holds its row within its bound at the largest each rule lets it be", () => {
    const k = emptyKept();
    const r = rules(k);
    // Every character the longest JSON escape there is, every text past its cut.
    const worst = "\u0001".repeat(EVENT_TEXT_MAX * 8);
    for (let i = 0; i < EVENTS_KEPT; i++)
      r.event({ kind: "proxy-refused", route: worst, at: worst, why: worst, cli: worst });
    const big = Number.MAX_SAFE_INTEGER;
    for (let i = 0; i < WAITING_MAX; i++) k.waiting.set(big - i, big);
    for (let i = 0; i < CAPS.inFlight; i++) {
      k.inFlight.set(big - i, 1.2345678901234567e300);
      k.leases.set(big - i, big);
    }
    Object.assign(k, { requests: big, counts: big, spent: 1.2345678901234567e300, dropped: big });
    const bytes = new TextEncoder().encode(JSON.stringify(Meter.rowOf(big, k))).length;
    expect(bytes).toBeLessThanOrEqual(KEPT_BYTES_MAX);
    // What that comes to, for the bound's statement.
    expect(bytes).toBeGreaterThan(KEPT_BYTES_MAX / 2);
  });

  it("once closed, admits nothing and lets no call's place go, whoever asks", () => {
    const k = emptyKept();
    const r = rules(k);
    const live = {
      token: "fake-proxy-token",
      running: true,
      deadline: 1e15,
      provider: "anthropic",
      model: "m",
    } as const;
    for (let i = 0; i < CAPS.inFlight; i++) r.admit(live, "generation", "usd", 1, 0);
    const waiting = r.admit(live, "generation", "usd", 1, 0);
    if (waiting._tag !== "Wait") throw new Error(waiting._tag);
    r.close();
    const closed = JSON.stringify(Meter.rowOf(1, k));
    expect(r.admit(live, "generation", "usd", 1, 0)).toEqual({ _tag: "Ended" });
    r.withdraw(waiting.ticket);
    r.settle(1, 1, usage);
    r.cut(2);
    expect(JSON.stringify(Meter.rowOf(1, k))).toBe(closed);
  });

  it("reads a row whole or not at all: no field missing, of another kind, or more", () => {
    const whole = Meter.rowOf(1, emptyKept());
    expect(Meter.keptFor(whole, 1).requests).toBe(0);
    // Another attempt's row: no record of this attempt, not a broken one.
    expect(Meter.keptFor({ ...whole, kept: { ...whole.kept, requests: 5 } }, 2).requests).toBe(0);
    const unreadable: Array<[string, unknown]> = [
      ["an empty record", { attempt: 1, kept: {} }],
      ["a foreign object", { attempt: 1, kept: { hello: "world" } }],
      ["a field missing", { attempt: 1, kept: { ...whole.kept, spent: undefined } }],
      ["a field more", { attempt: 1, kept: { ...whole.kept, extra: 1 } }],
      ["tokens as an array", { attempt: 1, kept: { ...whole.kept, tokens: [1, 2, 3, 4, 5] } }],
      ["tokens as text", { attempt: 1, kept: { ...whole.kept, tokens: "12345" } }],
      ["a kind of token missing", { attempt: 1, kept: { ...whole.kept, tokens: { input: 1 } } }],
      [
        "a token's count not a number",
        { attempt: 1, kept: { ...whole.kept, tokens: { ...whole.kept.tokens, output: "4" } } },
      ],
      ["events not a list", { attempt: 1, kept: { ...whole.kept, events: {} } }],
      [
        "a pair's element not a number",
        { attempt: 1, kept: { ...whole.kept, inFlight: [[1, "2"]] } },
      ],
      ["a unit not one", { attempt: 1, kept: { ...whole.kept, unit: "eur" } }],
      ["closed not a truth", { attempt: 1, kept: { ...whole.kept, closed: 0 } }],
      ["an event that is none", { attempt: 1, kept: { ...whole.kept, events: [1] } }],
      ["a row with no attempt", { kept: whole.kept }],
      ["a row whose attempt is not a number", { attempt: "1", kept: whole.kept }],
      ["a row of no shape", "a row"],
      ["a row with more", { ...whole, more: true }],
    ];
    for (const [what, row] of unreadable)
      expect(() => Meter.keptFor(row as never, 1), what).toThrow(KeptUnreadable);
  });

  it("is closed for every rule, a record read back closed with a call still in it too", () => {
    // Not a record `close` makes: one closed with a call and a waiter, as a row could hold it.
    const k = decodeKept({
      ...Meter.rowOf(1, emptyKept()).kept,
      inFlight: [[1, 2]],
      leases: [[1, 1e15]],
      waiting: [[1, 0]],
      closed: true,
    });
    const r = rules(k);
    const before = JSON.stringify(Meter.rowOf(1, k));
    r.settle(1, 2, usage);
    r.cut(1);
    r.withdraw(1);
    r.answered("refusal");
    r.event({ kind: "proxy-cap", cap: "spend" });
    r.close();
    expect(JSON.stringify(Meter.rowOf(1, k))).toBe(before);
  });

  it("cuts a text at a whole character, never half of a pair", () => {
    const text = `${"a".repeat(EVENT_TEXT_MAX - 2)}😀${"b".repeat(10)}`;
    const k = emptyKept();
    rules(k).event({ kind: "proxy-refused", route: "r", at: text, why: "w", cli: "c" });
    const at = (k.events[0] as { at: string }).at;
    expect(at.length).toBeLessThanOrEqual(EVENT_TEXT_MAX);
    expect(at.isWellFormed()).toBe(true);
    expect(keyShown(`${"k".repeat(63)}😀tail`).isWellFormed()).toBe(true);
  });

  it.effect("stops counting the provider's refusals, and writes nothing past the count", () =>
    Effect.gen(function* () {
      const { h, runner, writes } = yield* started;
      const kept = emptyKept();
      kept.refusals = REFUSALS_MAX;
      yield* h.storage.putMeter(Meter.rowOf(1, kept));
      const n = writes.n;
      yield* runner.meter.answered(caller, "refusal");
      expect([Meter.keptFor(yield* h.storage.meter, 1).refusals, writes.n]).toEqual([
        REFUSALS_MAX,
        n,
      ]);
    }),
  );

  it.effect("lets a call already waiting go on asking when the waiting places are full", () =>
    Effect.gen(function* () {
      const { runner } = yield* started;
      for (let i = 0; i < CAPS.inFlight; i++)
        admitted(yield* runner.meter.admit(caller, "generation", "usd", 1));
      const first = yield* runner.meter.admit(caller, "generation", "usd", 1);
      if (first._tag !== "Wait") throw new Error(first._tag);
      for (let i = 1; i < WAITING_MAX; i++)
        yield* runner.meter.admit(caller, "generation", "usd", 1);
      expect((yield* runner.meter.admit(caller, "generation", "usd", 1))._tag).toBe("Capped");
      expect(yield* runner.meter.admit(caller, "generation", "usd", 1, first.ticket)).toMatchObject(
        {
          _tag: "Wait",
          ticket: first.ticket,
        },
      );
    }),
  );

  it.effect(
    "fails a call over a row it cannot read: what the job spent is never read as nothing",
    () =>
      Effect.gen(function* () {
        const { h, runner } = yield* started;
        yield* h.storage.putMeter({ attempt: 1, kept: { spent: "lots" } as never });
        const exit = yield* Effect.exit(runner.meter.admit(caller, "generation", "usd", 1));
        expect(Exit.isFailure(exit)).toBe(true);
      }),
  );
});

describe("what the job's result carries of the record", () => {
  it.effect("is none while the attempt runs, and changes nothing", () =>
    Effect.gen(function* () {
      const { h, runner, writes } = yield* started;
      const call = admitted(yield* runner.meter.admit(caller, "generation", "usd", 1));
      const n = writes.n;
      expect(yield* runner.metered(1)).toBeUndefined();
      expect(writes.n).toBe(n);
      // The call is still open, and the job admits on.
      yield* runner.meter.settle(caller, call.id, 0.5, usage);
      admitted(yield* runner.meter.admit(caller, "generation", "usd", 1));
      expect(Meter.keptFor(yield* h.storage.meter, 1).cut).toBe(0);
      expect(yield* runner.metering(1)).toBe(1);
      expect(yield* runner.metering(2)).toBeUndefined();
      // Past its lease, the call is no longer counted in flight, and nothing is written for it.
      const m = writes.n;
      yield* TestClock.adjust(CAPS.callMs);
      expect(yield* runner.metering(1)).toBe(0);
      expect(writes.n).toBe(m);
    }),
  );

  it.effect("is read once the attempt has ended: every open call cut, the record closed", () =>
    Effect.gen(function* () {
      const { h, runner, writes } = yield* startedWith("review");
      const settled = admitted(yield* runner.meter.admit(caller, "generation", "usd", 1));
      yield* runner.meter.settle(caller, settled.id, 0.25, usage);
      const open = admitted(yield* runner.meter.admit(caller, "generation", "usd", 2));
      admitted(yield* runner.meter.admit(caller, "generation", "usd", 3));
      yield* runner.meter.answered(caller, "model-response");
      yield* runner.done(caller);
      yield* runner.settled;
      // Its container stopped with calls in flight: the result waits on them, up to the bound.
      expect(h.s.job?.phase).toMatchObject({ _tag: "Stopping", settleBy: R.SETTLE_MS });
      expect(Meter.ended(h.s.job as R.Job)).toBe(false);
      yield* TestClock.adjust(R.SETTLE_MS);
      yield* runner.alarm;
      yield* runner.settled;
      expect(Meter.ended(h.s.job as R.Job)).toBe(true);
      const read = yield* runner.metered(1);
      expect(read).toEqual({
        unit: "usd",
        amount: 5.25,
        tokens: usage,
        model: "claude-opus-5-5",
        refusals: 0,
        responses: 1,
        cut: 2,
      });
      expect(yield* runner.metering(1)).toBe(0);
      // Closed: every call of the port's after it changes nothing, and writes nothing.
      const row = yield* h.storage.meter;
      const n = writes.n;
      yield* runner.meter.settle(caller, open.id, 0.1, usage);
      yield* runner.meter.cut(caller, open.id);
      yield* runner.meter.answered(caller, "refusal");
      yield* runner.meter.event(caller, { kind: "proxy-cap", cap: "spend" });
      yield* runner.meter.withdraw(caller, 1);
      expect(yield* runner.meter.admit(caller, "generation", "usd", 1)).toEqual({ _tag: "Ended" });
      expect(yield* runner.metered(1)).toEqual(read);
      expect([yield* h.storage.meter, writes.n]).toEqual([row, n]);
    }),
  );

  it.effect(
    "is read in every state that holds the attempt's result, the same each time, and in no other",
    () =>
      Effect.gen(function* () {
        /** A review that spent, run to done, and the summaries and states seen on the way. */
        const run = (
          h: ReturnType<typeof harness>,
          runner: Effect.Success<ReturnType<typeof JR.make>>,
        ) =>
          Effect.gen(function* () {
            const seen: Array<readonly [string, boolean, unknown]> = [];
            const look = Effect.gen(function* () {
              const job = h.s.job as R.Job;
              seen.push([R.stateOf(job), "result" in job.phase, yield* runner.metered(1)]);
            });
            yield* look;
            const call = admitted(yield* runner.meter.admit(caller, "generation", "usd", 1));
            yield* runner.meter.settle(caller, call.id, 0.5, usage);
            yield* runner.meter.answered(caller, "model-response");
            yield* look;
            yield* runner.done(caller);
            yield* runner.settled;
            yield* look;
            return seen;
          });
        // One delivered: done, told, acked.
        const a = yield* startedWith("review");
        const seen = [...(yield* run(a.h, a.runner))];
        yield* a.runner.ack(1);
        seen.push([R.stateOf(a.h.s.job as R.Job), true, yield* a.runner.metered(1)]);
        // One never acked: past its telling, undeliverable.
        const b = yield* startedWith("review");
        const other = [...(yield* run(b.h, b.runner))];
        yield* TestClock.adjust(R.NOTIFY_FOR_MS);
        yield* b.runner.alarm;
        other.push([R.stateOf(b.h.s.job as R.Job), true, yield* b.runner.metered(1)]);
        const states = [...seen, ...other].map(([state]) => state);
        for (const state of ["Running:working", "Notifying", "Delivered", "Undeliverable"])
          expect(states).toContain(state);
        const summary = seen.find(([, holds]) => holds)?.[2];
        expect(summary).toMatchObject({ amount: 0.5, responses: 1 });
        for (const [state, holds, read] of [...seen, ...other])
          expect(read, state).toEqual(holds ? summary : undefined);
      }),
  );

  it.effect("is not read while its calls may still settle, its open call left its own", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* startedWith("review");
      const open = admitted(yield* runner.meter.admit(caller, "generation", "usd", 1));
      yield* runner.done(caller);
      yield* runner.settled;
      // Stopping holds the result while the call may still settle: as the machine leaves it.
      expect(h.s.job?.phase._tag).toBe("Stopping");
      const row = yield* h.storage.meter;
      expect(yield* runner.metered(1)).toBeUndefined();
      expect(yield* runner.metering(1)).toBe(1);
      expect(yield* h.storage.meter).toEqual(row);
      // Past the bound, the result is the attempt's to tell: the call is cut then.
      yield* TestClock.adjust(R.SETTLE_MS);
      yield* runner.alarm;
      yield* runner.settled;
      expect(h.s.job?.phase._tag).toBe("Notifying");
      expect(yield* runner.metered(1)).toMatchObject({ amount: 1, cut: 1 });
      expect(open.id).toBe(1);
    }),
  );

  it.effect("gives the delivery one outcome however often it is read, a late refusal between", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* startedWith("review");
      // A provider refused, and no model answered: the program's word that it was unavailable.
      yield* runner.meter.answered(caller, "refusal");
      yield* runner.done(caller);
      yield* runner.settled;
      const first = yield* runner.metered(1);
      yield* runner.meter.answered(caller, "model-response");
      yield* runner.meter.answered(caller, "refusal");
      const second = yield* runner.metered(1);
      const job = h.s.job as R.Job;
      const ending: R.Result = { _tag: "Failure", failure: "Unfinished", reason: "out of credit" };
      const handed = {
        result: { outcome: { type: "unavailable", reason: "out of credit" }, events: [] },
      } as unknown as D.Handed;
      const once = D.deliveredOf(job, ending, handed, first);
      expect(D.deliveredOf(job, ending, handed, second)).toEqual(once);
      expect(once.ran?.outcome.type).toBe("unavailable");
    }),
  );

  it.effect("is none for another attempt, and for a job never granted the proxy", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* startedWith("review");
      yield* runner.done(caller);
      yield* runner.settled;
      expect(yield* runner.metered(2)).toBeUndefined();
      const job = h.s.job as R.Job;
      const kept = Meter.keptFor(undefined, 1);
      expect(
        Meter.meteredOf({ ...job, derived: { ...job.derived, agent: false } } as R.Job, kept),
      ).toBeUndefined();
      // One granted with no call carries what it spent: nothing.
      expect(Meter.meteredOf(job, kept)).toMatchObject({ unit: null, amount: 0, cut: 0 });
    }),
  );
});
