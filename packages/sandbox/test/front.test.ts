// A requester's front: bound to the requester's tag when it is built, it reaches that requester's
// jobs only. A job of another requester's, or a name no job can have, however it is given, is told
// as a job never begun. What it is given is read once, as plain data, and everything comes of that.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as F from "../src/front.ts";
import * as JR from "../src/JobRunner.ts";
import * as J from "../src/job.ts";
import { memoryRunners } from "../src/testing.ts";
import { harness } from "./support/custodyHarness.ts";
import { requestOf } from "./support/request.ts";

const NONE = { _tag: "None" };

/** Each key's runner, real, over a store of its own; every call made of it logged. */
const world = () => {
  const calls: Array<string> = [];
  let made = 0;
  const w = memoryRunners((_key) =>
    Effect.suspend(() => {
      made++;
      const h = harness();
      return Effect.map(
        JR.make(h.storage, h.alarm, h.ports),
        (r): F.RunnerApi => ({
          start: (input) =>
            Effect.andThen(
              Effect.sync(() => calls.push("start")),
              r.start(input),
            ),
          status: Effect.andThen(
            Effect.sync(() => calls.push("status")),
            r.status,
          ),
          cancel: (d) =>
            Effect.andThen(
              Effect.sync(() => calls.push("cancel")),
              r.cancel(d),
            ),
          ack: (a) =>
            Effect.andThen(
              Effect.sync(() => calls.push("ack")),
              r.ack(a),
            ),
          result: (a) =>
            Effect.andThen(
              Effect.sync(() => calls.push("result")),
              r.result(a),
            ),
        }),
      );
    }),
  );
  return { ...w, calls, made: () => made };
};

const { requesterTag: _, ...asked } = requestOf("review");
const request = asked as F.Asked;
const job: F.JobOf = {
  installationId: asked.installationId,
  repoId: asked.repoId,
  requesterId: asked.requesterId,
};

/** A review job of the queue's, started through its front. */
const started = Effect.gen(function* () {
  const w = world();
  const queue = F.make("queue", w.runners);
  const review = F.make("review", w.runners);
  expect(yield* queue.start(request)).toMatchObject({ _tag: "Accepted" });
  return { w, queue, review };
});

describe("a requester's front", () => {
  it.effect("reaches its own jobs, and tells another's front nothing of them", () =>
    Effect.gen(function* () {
      const { w, queue, review } = yield* started;
      const status = yield* queue.status(job);
      expect(status).toMatchObject({ attempt: 1, state: "Running:booting" });
      expect(w.keys()).toEqual([yield* J.keyOf({ ...job, requesterTag: "queue" })]);
      // The review's front, naming the same job: a job never begun, and nothing changed.
      expect(yield* review.status(job)).toBeUndefined();
      expect(yield* review.result(job, 1)).toEqual(NONE);
      yield* review.cancel(job, (status as F.Status).digest);
      yield* review.ack(job, 1);
      expect(yield* queue.status(job)).toEqual(status);
    }),
  );

  it.effect("asks the runner each question it is asked of its own job", () =>
    Effect.gen(function* () {
      const { w, queue } = yield* started;
      w.calls.length = 0;
      yield* queue.cancel(job, "not the digest");
      yield* queue.ack(job, 1);
      expect(yield* queue.result(job, 1)).toEqual(NONE);
      expect(w.calls).toEqual(["cancel", "ack", "result"]);
    }),
  );

  it.effect("binds its own tag whatever a request or a job's name carries", () =>
    Effect.gen(function* () {
      const { w, queue, review } = yield* started;
      // A request carrying another tag is started as the front's own, under the front's key.
      const smuggled = { ...asked, requesterId: "other", requesterTag: "review" };
      expect(yield* queue.start(smuggled as unknown as F.Asked)).toMatchObject({
        _tag: "Accepted",
      });
      const other = { ...job, requesterId: "other" };
      expect(yield* review.status(other)).toBeUndefined();
      // The request it holds is the front's: its digest, which covers every field, says so.
      expect(yield* queue.status(other)).toMatchObject({
        attempt: 1,
        digest: yield* JR.digestOf({ ...smuggled, requesterTag: "queue" } as J.Request),
      });
      expect(w.keys()).toContain(yield* J.keyOf({ ...other, requesterTag: "queue" }));
      // A job's name carrying another tag is read for its ids alone.
      const named = { ...job, requesterTag: "queue" } as unknown as F.JobOf;
      expect(yield* review.status(named)).toBeUndefined();
      expect(yield* queue.status(named)).toMatchObject({ attempt: 1 });
    }),
  );

  it.effect("reads what it is given once, as plain data, and keys and stores that alone", () =>
    Effect.gen(function* () {
      const w = world();
      const queue = F.make("queue", w.runners);
      // Read twice, it would name two jobs: read once, it names the first.
      let reads = 0;
      const shifting = {
        ...asked,
        get requesterId() {
          return reads++ === 0 ? "first" : "second";
        },
      };
      expect(yield* queue.start(shifting as unknown as F.Asked)).toMatchObject({
        _tag: "Accepted",
      });
      const first = { ...job, requesterId: "first" };
      expect(yield* queue.status(first)).toMatchObject({
        digest: yield* JR.digestOf({
          ...asked,
          requesterId: "first",
          requesterTag: "queue",
        } as J.Request),
      });
      expect(w.keys()).toEqual([yield* J.keyOf({ ...first, requesterTag: "queue" })]);
      // What `toJSON` gives is what it is, once.
      const viaJson = { toJSON: () => ({ ...asked, requesterId: "json" }) };
      expect(yield* queue.start(viaJson as unknown as F.Asked)).toMatchObject({ _tag: "Accepted" });
      expect(yield* queue.status({ ...job, requesterId: "json" })).toMatchObject({ attempt: 1 });
    }),
  );

  it.effect("refuses what does not decode as a request before reaching any runner", () =>
    Effect.gen(function* () {
      const w = world();
      const queue = F.make("queue", w.runners);
      // Its fields on its prototype: not its own, so not read.
      for (const bad of [null, undefined, Object.create(asked), { ...asked, prNumber: "5" }]) {
        const exit = yield* Effect.exit(queue.start(bad as F.Asked));
        expect(Exit.isFailure(exit), String(bad)).toBe(true);
        expect(JSON.stringify(exit)).toContain("InvalidRequest");
      }
      expect([w.keys(), w.made()]).toEqual([[], 0]);
    }),
  );

  it.effect("tells a name no job can have as a job never begun, and reaches no runner for it", () =>
    Effect.gen(function* () {
      const w = world();
      const queue = F.make("queue", w.runners);
      for (const bad of [
        { ...job, installationId: 0 },
        { ...job, repoId: 1.5 },
        { ...job, requesterId: "" },
        null,
        undefined,
        "a job",
      ]) {
        const named = bad as unknown as F.JobOf;
        expect(yield* queue.status(named), JSON.stringify(bad)).toBeUndefined();
        expect(yield* queue.result(named, 1)).toEqual(NONE);
        yield* queue.ack(named, 1);
        yield* queue.cancel(named, "d");
      }
      expect([w.keys(), w.calls]).toEqual([[], []]);
    }),
  );

  it.effect("names a delivery's job by its who, for that requester's front", () =>
    Effect.gen(function* () {
      const { queue } = yield* started;
      const who = { requesterTag: "queue", ...job };
      expect(F.jobOf(who)).toEqual(job);
      expect(yield* queue.status(F.jobOf(who))).toMatchObject({ attempt: 1 });
    }),
  );

  it("is built only with a tag a request may carry", () => {
    const w = world();
    for (const tag of ["", "a\u0000b", "\ud800", "ü".repeat(J.TAG_MAX / 2 + 1)])
      expect(() => F.make(tag, w.runners), JSON.stringify(tag)).toThrow();
    expect(F.make("review", w.runners).tag).toBe("review");
  });
});

describe("runners in memory", () => {
  it.effect("make one runner for a key, however many ask for it at once", () =>
    Effect.gen(function* () {
      const w = world();
      const key = yield* J.keyOf({ ...job, requesterTag: "queue" });
      const [a, b] = yield* Effect.all([w.runners(key), w.runners(key)], {
        concurrency: "unbounded",
      });
      expect(a).toBe(b);
      expect(w.made()).toBe(1);
    }),
  );
});
