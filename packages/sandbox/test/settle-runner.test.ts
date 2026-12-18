// The settle wait as the runner's object runs it: the calls in flight are counted in the very
// transaction of the step that ends the job, so a call admitted while its container was being
// found gone is counted, and none is admitted once that step has left the run.
import { describe, expect, it } from "@effect/vitest";
import { Price } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import * as JR from "../src/JobRunner.ts";
import * as R from "../src/runner.ts";
import { harness } from "./support/custodyHarness.ts";
import { requestOf } from "./support/request.ts";

const caller = { attempt: 1, run: 1 };
const usage: Price.Usage = { ...Price.EMPTY_USAGE, input: 100, output: 40 };
type Runner = Effect.Success<ReturnType<typeof JR.make>>;

describe("the settle wait in the runner's object", () => {
  it.effect(
    "counts a call admitted while the container was found gone, and admits none after",
    () =>
      Effect.gen(function* () {
        const h = harness();
        const ref: { runner?: Runner; admitted?: { readonly _tag: string; readonly id?: number } } =
          {};
        const runner = yield* JR.make(h.storage, h.alarm, {
          ...h.ports,
          containers: {
            ...h.ports.containers,
            // The container is lost; a call is admitted after its liveness check was asked and
            // before the step that takes the answer.
            status: () =>
              Effect.gen(function* () {
                if (ref.admitted === undefined && ref.runner !== undefined)
                  ref.admitted = yield* ref.runner.meter.admit(caller, "generation", "usd", 5);
                return JR.Did(false);
              }),
          },
        });
        ref.runner = runner;
        yield* runner.start(requestOf("review"));
        yield* runner.spec(caller);
        expect(R.stateOf(h.s.job as R.Job)).toBe("Running:working");
        yield* TestClock.adjust(R.TICK_MS);
        yield* runner.alarm;
        yield* runner.settled;
        expect(ref.admitted?._tag).toBe("Admitted");
        // Lost, with the call counted: it waits, telling nothing.
        expect(h.s.job?.phase).toMatchObject({
          _tag: "Settling",
          result: { _tag: "Failure", failure: "Lost" },
        });
        // From that step on, nothing more is admitted.
        expect((yield* runner.meter.admit(caller, "generation", "usd", 1))._tag).not.toBe(
          "Admitted",
        );
        // The call settles at nothing: told at the next tick, nothing cut.
        yield* runner.meter.settle(caller, ref.admitted?.id as number, 0, usage);
        yield* TestClock.adjust(R.STOP_TICK_MS);
        yield* runner.alarm;
        yield* runner.settled;
        expect(h.s.job?.phase._tag).toBe("Notifying");
        expect(yield* runner.metered(1)).toMatchObject({ amount: 0, cut: 0 });
      }),
  );

  it.effect("counts only the record's own attempt's calls", () =>
    Effect.gen(function* () {
      const h = harness();
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      yield* runner.start(requestOf("review"));
      yield* runner.spec(caller);
      expect((yield* runner.meter.admit(caller, "generation", "usd", 1))._tag).toBe("Admitted");
      const job = h.s.job as R.Job;
      const facts = JR.world(h.ports, h.storage).facts;
      if (facts === undefined) throw new Error("no facts");
      expect(yield* facts(job, 0)).toEqual({ attempt: 1, inFlight: 1 });
      expect(yield* facts({ ...job, attempt: 2 }, 0)).toEqual({ attempt: 2, inFlight: 0 });
    }),
  );
});
