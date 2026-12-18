// The delivery of an attempt as the runner puts it together: only once the machine tells its result
// (its container known stopped, its calls settled), from the record's result, what the JobBox handed
// back at done read again by the done check, and what the proxy's record metered.
import { describe, expect, it } from "@effect/vitest";
import { Price } from "@mergeloop/core";
import type { JobResult } from "@mergeloop/protocol";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import * as D from "../src/delivered.ts";
import * as JR from "../src/JobRunner.ts";
import type * as M from "../src/mailbox.ts";
import * as R from "../src/runner.ts";
import { harness } from "./support/custodyHarness.ts";
import { requestOf } from "./support/request.ts";

const caller = { attempt: 1, run: 1 };
const usage: Price.Usage = { ...Price.EMPTY_USAGE, input: 100, output: 40 };
const ran: JobResult = {
  outcome: { type: "done" },
  events: [{ kind: "verify", message: "make test" }],
};

/** A review started, its JobBox running, the runner over it; each `handed` call's parts kept. */
const started = Effect.gen(function* () {
  const h = harness();
  const asked: Array<ReadonlyArray<M.Part>> = [];
  const runner = yield* JR.make(h.storage, h.alarm, {
    ...h.ports,
    handed: (_job, parts) =>
      Effect.sync(() => {
        asked.push(parts);
        return { result: ran, review: { findings: [] } as never };
      }),
  });
  yield* runner.start(requestOf("review"));
  yield* runner.spec(caller);
  return { h, runner, asked };
});

const admitted = (a: { readonly _tag: string }) => {
  if (a._tag !== "Admitted") throw new Error(a._tag);
  return a as { readonly _tag: "Admitted"; readonly id: number };
};

describe("the delivery of an attempt", () => {
  it.effect(
    "is none until the machine tells the result, then the record's, read again the same",
    () =>
      Effect.gen(function* () {
        const { h, runner, asked } = yield* started;
        const call = admitted(yield* runner.meter.admit(caller, "generation", "usd", 1));
        yield* runner.meter.settle(caller, call.id, 0.5, usage);
        yield* runner.meter.answered(caller, "model-response");
        const open = admitted(yield* runner.meter.admit(caller, "generation", "usd", 2));
        expect(yield* runner.delivery(1)).toBeUndefined();
        yield* runner.done(caller);
        yield* runner.settled;
        // Stopped with a call in flight: still none, and the port is not asked.
        expect(h.s.job?.phase._tag).toBe("Stopping");
        expect(yield* runner.delivery(1)).toBeUndefined();
        expect(asked).toEqual([]);
        yield* TestClock.adjust(R.SETTLE_MS);
        yield* runner.alarm;
        yield* runner.settled;
        expect(h.s.job?.phase._tag).toBe("Notifying");
        const job = h.s.job as R.Job;
        const told = yield* runner.delivery(1);
        expect(told).toEqual({
          who: D.whoOf(job.request),
          attempt: 1,
          request: job.request,
          digest: job.digest,
          ending: { _tag: "Output", output: "ok" },
          ran,
          review: { findings: [] },
          answer: null,
          // The call still open at the bound is cut at what it reserved.
          metered: {
            unit: "usd",
            amount: 2.5,
            tokens: usage,
            model: "claude-opus-5-5",
            refusals: 0,
            responses: 1,
            cut: 1,
          },
        });
        expect(open.id).toBe(2);
        // The parts the JobBox's done stored, as its done answer recorded them.
        expect(asked).toEqual([[]]);
        // Acked, the same.
        yield* runner.ack(1);
        expect(h.s.job?.phase._tag).toBe("Delivered");
        expect(yield* runner.delivery(1)).toEqual(told);
        expect(yield* runner.delivery(2)).toBeUndefined();
      }),
  );

  it.effect("carries no report when no JobBox said done", () =>
    Effect.gen(function* () {
      const { h, runner, asked } = yield* started;
      yield* runner.cancel((h.s.job as R.Job).digest);
      yield* runner.settled;
      yield* runner.alarm;
      yield* runner.settled;
      expect(h.s.job?.phase._tag).toBe("Notifying");
      expect(yield* runner.delivery(1)).toMatchObject({
        ending: { _tag: "Failure", failure: "Cancelled" },
        ran: null,
        review: null,
        answer: null,
      });
      expect(asked).toEqual([]);
    }),
  );
});
