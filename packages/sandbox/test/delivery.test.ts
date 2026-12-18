// The delivery of an attempt as the runner puts it together: only once the machine tells its
// result, whole, in one transaction: the record's result, the JobBox's files at done read from the
// parts its done stored (by the run that said done) and decoded by the job program's own check,
// and what the proxy's record metered. A part the done names and the rows have lost is a failure,
// never a delivery with a file left out.
import { describe, expect, it } from "@effect/vitest";
import { Price } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { TestClock } from "effect/testing";
import * as Handed from "../../job/src/handed.ts";
import type * as D from "../src/delivered.ts";
import * as JR from "../src/JobRunner.ts";
import type * as M from "../src/mailbox.ts";
import * as R from "../src/runner.ts";
import * as Spec from "../src/spec.ts";
import { harness } from "./support/custodyHarness.ts";
import { requestOf } from "./support/request.ts";

const usage: Price.Usage = { ...Price.EMPTY_USAGE, input: 100, output: 40 };
const text = (s: string) => new TextEncoder().encode(s);
const RESULT = '{"outcome":{"type":"done"},"events":[{"kind":"verify","message":"make test"}]}';
const REVIEW = '{"summary":"looks fine","findings":[]}';

/** An upload's body that carries its bytes, for the store to keep. */
type Bytes = M.Body & { readonly bytes: Uint8Array };
const body = (s: string): Bytes => ({ cancel: Effect.void, bytes: text(s) });

/** The job program's own check, as the platform's `handed` port runs it. */
const handed = (job: R.Job, files: D.Files): D.Handed | null => {
  const task = (JSON.parse(Spec.jobSpecOf(job, null)) as { task: Handed.Task }).task;
  const checked = Handed.check(task, files as Handed.Files<true>);
  return checked._tag === "Accepted" ? checked : null;
};

/** A job's runner over a part store that keeps each part's bytes by its key. */
const runnerFor = (task: Parameters<typeof requestOf>[0]) =>
  Effect.gen(function* () {
    const h = harness();
    const stored = new Map<string, Uint8Array>();
    const reads: Array<string> = [];
    const at = (k: M.PartKey) => `${k.attempt}/${k.run}/${k.name}/${k.seq}`;
    const parts: M.Parts<Bytes> = {
      put: (key, b) =>
        Effect.sync(() => {
          stored.set(at(key), b.bytes);
          return { sha256: String(stored.size).repeat(64) };
        }),
      delete: (key) => Effect.sync(() => void stored.delete(at(key))),
      read: (key) =>
        Effect.sync(() => {
          reads.push(at(key));
          return stored.get(at(key));
        }),
    };
    const runner = yield* JR.make<Bytes>(h.storage, h.alarm, { ...h.ports, parts, handed });
    yield* runner.start(requestOf(task));
    return { h, runner, stored, reads };
  });

const upload = (
  runner: Effect.Success<ReturnType<typeof runnerFor>>["runner"],
  caller: M.Caller,
  name: string,
  s: string,
) => runner.upload(caller, name, text(s).length, body(s));

describe("the delivery of an attempt", () => {
  it.effect("puts a file handed in several parts together, in the order they were stored", () =>
    Effect.gen(function* () {
      const { runner } = yield* runnerFor("review");
      const caller = { attempt: 1, run: 1 };
      yield* runner.spec(caller);
      yield* upload(runner, caller, "result.json", RESULT);
      const half = Math.floor(REVIEW.length / 2);
      yield* upload(runner, caller, "review.json", REVIEW.slice(0, half));
      yield* upload(runner, caller, "review.json", REVIEW.slice(half));
      yield* runner.done(caller);
      yield* runner.settled;
      expect(yield* runner.delivery(1)).toMatchObject({ review: JSON.parse(REVIEW) });
    }),
  );

  it.effect("is a review's files as its done stored them, read once told, the same again", () =>
    Effect.gen(function* () {
      const { h, runner, reads } = yield* runnerFor("review");
      const caller = { attempt: 1, run: 1 };
      yield* runner.spec(caller);
      yield* upload(runner, caller, "result.json", RESULT);
      yield* upload(runner, caller, "review.json", REVIEW);
      // Before its done, and before its result is told: none, and no call cut.
      const call = yield* runner.meter.admit(caller, "generation", "usd", 1);
      expect(call._tag).toBe("Admitted");
      expect(yield* runner.delivery(1)).toBeUndefined();
      yield* runner.done(caller);
      yield* runner.settled;
      expect(h.s.job?.phase._tag).toBe("Settling");
      expect(yield* runner.delivery(1)).toBeUndefined();
      // The call settles: told at the next tick, at what it cost.
      yield* runner.meter.settle(caller, (call as { id: number }).id, 0.25, usage);
      yield* TestClock.adjust(R.STOP_TICK_MS);
      yield* runner.alarm;
      yield* runner.settled;
      expect(h.s.job?.phase._tag).toBe("Notifying");
      const told = yield* runner.delivery(1);
      expect(told).toMatchObject({
        attempt: 1,
        ending: { _tag: "Output" },
        ran: JSON.parse(RESULT),
        review: JSON.parse(REVIEW),
        answer: null,
        metered: { amount: 0.25, cut: 0 },
      });
      expect(reads.sort()).toEqual(["1/1/result.json/0", "1/1/review.json/1"]);
      // Read again: the same, and nothing written.
      const row = yield* h.storage.meter;
      expect(yield* runner.delivery(1)).toEqual(told);
      expect(yield* h.storage.meter).toEqual(row);
      expect(yield* runner.delivery(2)).toBeUndefined();
    }),
  );

  it.effect("is a fix's report from the run that said done, not the job's last run", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* runnerFor("fix");
      const box = { attempt: 1, run: 1 };
      yield* runner.spec(box);
      yield* upload(runner, box, "result.json", RESULT);
      yield* upload(runner, box, "result.bundle", "bundle bytes");
      yield* runner.done(box);
      yield* runner.settled;
      // The Publisher, run 2, publishes; the branch moves; told.
      yield* runner.publisherFetched(1, 2);
      yield* runner.published(1, 2, { _tag: "Created", created: "c".repeat(40) });
      yield* runner.settled;
      expect([h.s.job?.phase._tag, h.s.job?.runs]).toEqual(["Notifying", 2]);
      expect(yield* runner.delivery(1)).toMatchObject({ ran: JSON.parse(RESULT), review: null });
    }),
  );

  it.effect("is a resolved rebase's report from its JobBox's run, between two Publishers", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* runnerFor("rebase");
      yield* runner.publisherFetched(1, 1);
      yield* runner.prepared(1, 1, { _tag: "Conflict" });
      yield* runner.settled;
      const box = { attempt: 1, run: 2 };
      yield* runner.spec(box);
      yield* upload(runner, box, "result.json", RESULT);
      yield* upload(runner, box, "result.bundle", "bundle bytes");
      yield* runner.done(box);
      yield* runner.settled;
      yield* runner.publisherFetched(1, 3);
      yield* runner.published(1, 3, { _tag: "Created", created: "c".repeat(40) });
      yield* runner.settled;
      expect([h.s.job?.phase._tag, h.s.job?.runs]).toEqual(["Notifying", 3]);
      expect(yield* runner.delivery(1)).toMatchObject({ ran: JSON.parse(RESULT) });
    }),
  );

  it.effect("is whole or a failure: never a told result with a file the rows have lost", () =>
    Effect.gen(function* () {
      const { h, runner, stored } = yield* runnerFor("review");
      const caller = { attempt: 1, run: 1 };
      yield* runner.spec(caller);
      yield* upload(runner, caller, "result.json", RESULT);
      yield* upload(runner, caller, "review.json", REVIEW);
      yield* runner.done(caller);
      yield* runner.settled;
      expect(h.s.job?.phase._tag).toBe("Notifying");
      stored.delete("1/1/review.json/1");
      const exit = yield* Effect.exit(runner.delivery(1));
      expect(exit).toEqual(Exit.fail(new JR.DeliveryUnreadable({ part: "1/1/review.json/1" })));
    }),
  );

  it.effect("reads no done but its own attempt's box", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* runnerFor("review");
      const caller = { attempt: 1, run: 1 };
      yield* runner.spec(caller);
      yield* upload(runner, caller, "result.json", RESULT);
      yield* upload(runner, caller, "review.json", REVIEW);
      yield* runner.done(caller);
      yield* runner.settled;
      h.s.box = { ...(h.s.box as M.Box), attempt: 2 };
      expect(yield* runner.delivery(1)).toMatchObject({ ran: null, review: null });
    }),
  );

  it.effect("is none once purged, however a purge and a read are interleaved", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* runnerFor("review");
      const caller = { attempt: 1, run: 1 };
      yield* runner.spec(caller);
      yield* upload(runner, caller, "result.json", RESULT);
      yield* upload(runner, caller, "review.json", REVIEW);
      yield* runner.done(caller);
      yield* runner.settled;
      yield* runner.ack(1);
      yield* TestClock.adjust(R.PURGE_AFTER_MS);
      // The read and the purge's tick raced: each is one transaction, so the read is the whole
      // delivery or none, whichever came first.
      const [read] = yield* Effect.all([runner.delivery(1), runner.alarm], {
        concurrency: "unbounded",
      });
      expect(read === undefined || read.ran !== null).toBe(true);
      yield* runner.settled;
      expect(h.s.job).toBeUndefined();
      expect(yield* runner.delivery(1)).toBeUndefined();
    }),
  );
});
