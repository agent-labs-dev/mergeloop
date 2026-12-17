// The model proxy's job record as the runner keeps it: the proxy's own rules over one row beside
// the record, the attempt's, across an eviction; nothing for another attempt; and what the job's
// result carries of it once the job has ended, its calls still open cut.
import { describe, expect, it } from "@effect/vitest";
import { Price } from "@mergeloop/core";
import { CAPS, EVENTS_KEPT } from "@mergeloop/proxy";
import * as Effect from "effect/Effect";
import * as JR from "../src/JobRunner.ts";
import * as Meter from "../src/meter.ts";
import type * as R from "../src/runner.ts";
import { harness } from "./support/custodyHarness.ts";
import { requestOf } from "./support/request.ts";

const caller = { attempt: 1, run: 1 };
const usage: Price.Usage = { ...Price.EMPTY_USAGE, input: 100, output: 40 };

/** An agent's fix started, its JobBox running, and the runner over it. */
const started = Effect.gen(function* () {
  const h = harness();
  const runner = yield* JR.make(h.storage, h.alarm, h.ports);
  yield* runner.start(requestOf("fix"));
  return { h, runner };
});

describe("the proxy's record, kept by the runner", () => {
  it.effect(
    "admits, settles and counts as the proxy's rules do, and keeps it across an eviction",
    () =>
      Effect.gen(function* () {
        const { h, runner } = yield* started;
        const now = 0;
        const first = yield* runner.meter.admit(caller, "generation", "usd", 1, now);
        expect(first).toMatchObject({ _tag: "Admitted", id: 1 });
        if (first._tag !== "Admitted") throw new Error(first._tag);
        yield* runner.meter.settle(caller, first.id, 0.5, usage);
        yield* runner.meter.answered(caller, "model-response");
        // Another instance over the same rows: the record is the row's.
        const again = yield* JR.make(h.storage, h.alarm, h.ports);
        const second = yield* again.meter.admit(caller, "generation", "usd", 2, now);
        expect(second).toMatchObject({ _tag: "Admitted", id: 2 });
        const kept = Meter.keptFor(yield* h.storage.meter, 1);
        expect([kept.requests, kept.spent, kept.responses, kept.inFlight.size]).toEqual([
          2, 0.5, 1, 1,
        ]);
        expect(kept.tokens).toEqual(usage);
      }),
  );

  it.effect(
    "refuses a call in another unit than the job's, and counts it as no provider's refusal",
    () =>
      Effect.gen(function* () {
        const { h, runner } = yield* started;
        yield* runner.meter.admit(caller, "generation", "usd", 1, 0);
        expect(yield* runner.meter.admit(caller, "generation", "tokens", 1, 0)).toEqual({
          _tag: "Capped",
          cap: "unit",
        });
        const kept = Meter.keptFor(yield* h.storage.meter, 1);
        expect([kept.unit, kept.requests, kept.refusals]).toEqual(["usd", 1, 0]);
      }),
  );

  it.effect(
    "changes nothing for another attempt, and ends the calls of a run no longer running",
    () =>
      Effect.gen(function* () {
        const { h, runner } = yield* started;
        const other = { attempt: 2, run: 1 };
        expect(yield* runner.meter.admit(other, "generation", "usd", 1, 0)).toEqual({
          _tag: "Ended",
        });
        yield* runner.meter.answered(other, "refusal");
        yield* runner.meter.event(other, { kind: "proxy-cap", cap: "spend" });
        expect(yield* h.storage.meter).toBeUndefined();
        expect(yield* runner.meter.ended(caller)).toBe(false);
        expect(yield* runner.meter.ended({ attempt: 1, run: 2 })).toBe(true);
        expect(yield* runner.meter.ended(other)).toBe(true);
      }),
  );

  it.effect("keeps a call's place among those waiting across an eviction", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* started;
      const ids: Array<number> = [];
      for (let i = 0; i < CAPS.inFlight; i++) {
        const a = yield* runner.meter.admit(caller, "generation", "usd", 1, 0);
        if (a._tag === "Admitted") ids.push(a.id);
      }
      const waiting = yield* runner.meter.admit(caller, "generation", "usd", 1, 0);
      expect(waiting).toMatchObject({ _tag: "Wait", cap: "in-flight" });
      if (waiting._tag !== "Wait") throw new Error(waiting._tag);
      const again = yield* JR.make(h.storage, h.alarm, h.ports);
      // A newcomer waits behind it; once room is made, it goes first.
      expect(yield* again.meter.admit(caller, "generation", "usd", 1, 1)).toMatchObject({
        _tag: "Wait",
      });
      yield* again.meter.settle(caller, ids[0] ?? 0, 1, usage);
      expect(
        yield* again.meter.admit(caller, "generation", "usd", 1, 2, waiting.ticket),
      ).toMatchObject({ _tag: "Admitted" });
    }),
  );

  it("reads a row of another attempt as no record at all", () => {
    expect(Meter.keptFor({ attempt: 1, kept: '{"requests":5}' }, 2).requests).toBe(0);
    expect(Meter.keptFor(undefined, 2).inFlight.size).toBe(0);
  });

  it.effect("keeps a bounded few of the job's events, and counts the rest", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* started;
      for (let i = 0; i < EVENTS_KEPT + 3; i++)
        yield* runner.meter.event(caller, { kind: "proxy-cap", cap: "in-flight" });
      const kept = Meter.keptFor(yield* h.storage.meter, 1);
      expect([kept.events.length, kept.dropped]).toEqual([EVENTS_KEPT, 3]);
    }),
  );

  it.effect(
    "is carried by the result once the job has ended: open calls cut, with the grant's model",
    () =>
      Effect.gen(function* () {
        const { h, runner } = yield* started;
        const settled = yield* runner.meter.admit(caller, "generation", "usd", 1, 0);
        if (settled._tag !== "Admitted") throw new Error(settled._tag);
        yield* runner.meter.settle(caller, settled.id, 0.25, usage);
        const open = yield* runner.meter.admit(caller, "generation", "usd", 2, 0);
        if (open._tag !== "Admitted") throw new Error(open._tag);
        yield* runner.meter.answered(caller, "model-response");
        expect(yield* runner.metered(1)).toEqual({
          unit: "usd",
          amount: 2.25,
          tokens: usage,
          model: "claude-opus-5-5",
          refusals: 0,
          responses: 1,
          cut: 1,
        });
        // The call cut is ended: its settle, come late, changes nothing, and nothing is left open.
        yield* runner.meter.settle(caller, open.id, 0.1, usage);
        expect(yield* runner.metered(1)).toMatchObject({ amount: 2.25, tokens: usage, cut: 1 });
        expect(yield* runner.metered(2)).toBeUndefined();
        // A job never granted the proxy carries none.
        const job = h.s.job as R.Job;
        expect(
          Meter.meteredOf(
            { ...job, derived: { ...job.derived, agent: false } } as R.Job,
            Meter.keptFor(undefined, 1),
          ),
        ).toBeUndefined();
        // One granted with no call carries what it spent: nothing.
        expect(Meter.meteredOf(job, Meter.keptFor(undefined, 1))).toMatchObject({
          unit: null,
          amount: 0,
          cut: 0,
        });
      }),
  );
});
