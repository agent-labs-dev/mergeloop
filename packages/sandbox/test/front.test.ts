// A requester's front: bound to the requester's tag when it is built, it reaches that requester's
// jobs only. A job of another requester's, however it is named, is told as a job never begun.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as F from "../src/front.ts";
import * as JR from "../src/JobRunner.ts";
import * as J from "../src/job.ts";
import { harness } from "./support/custodyHarness.ts";
import { requestOf } from "./support/request.ts";

const NONE = { _tag: "None" };

/** Each key's runner, real, over a store of its own, made on first use. */
const world = () =>
  F.memory((_key) =>
    Effect.suspend(() => {
      const h = harness();
      return JR.make(h.storage, h.alarm, h.ports);
    }),
  );

/** A review job of the queue's, started through its front: the fronts, the job's ids, and the runners. */
const started = Effect.gen(function* () {
  const w = world();
  const queue = F.make("queue", w.runners);
  const review = F.make("review", w.runners);
  const { requesterTag: _, ...request } = requestOf("review");
  expect(yield* queue.start(request)).toMatchObject({ _tag: "Accepted" });
  const job: F.JobOf = {
    installationId: request.installationId,
    repoId: request.repoId,
    requesterId: request.requesterId,
  };
  return { w, queue, review, job, request };
});

describe("a requester's front", () => {
  it.effect("reaches its own jobs, and tells another's front nothing of them", () =>
    Effect.gen(function* () {
      const { w, queue, review, job } = yield* started;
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

  it.effect("binds its own tag whatever a request or a job's name carries", () =>
    Effect.gen(function* () {
      const { w, queue, review, job, request } = yield* started;
      // A request carrying another tag is started as the front's own, under the front's key.
      const smuggled = { ...request, requesterId: "other", requesterTag: "review" };
      expect(yield* queue.start(smuggled)).toMatchObject({ _tag: "Accepted" });
      const other = { ...job, requesterId: "other" };
      expect(yield* review.status(other)).toBeUndefined();
      // The request it holds is the front's: its digest, which covers every field, says so.
      expect(yield* queue.status(other)).toMatchObject({
        attempt: 1,
        digest: yield* JR.digestOf({ ...smuggled, requesterTag: "queue" }),
      });
      expect(w.keys()).toContain(yield* J.keyOf({ ...other, requesterTag: "queue" }));
      // A job's name carrying another tag is read for its ids alone.
      const named = { ...job, requesterTag: "queue" } as F.JobOf;
      expect(yield* review.status(named)).toBeUndefined();
      expect(yield* queue.status(named)).toMatchObject({ attempt: 1 });
      // @ts-expect-error: a job is named without its requester, which the front binds.
      yield* queue.status({ ...job, requesterTag: "review" });
    }),
  );

  it.effect("tells ids no job can have as a job never begun, and reaches no runner for them", () =>
    Effect.gen(function* () {
      const { w, queue, job, request } = yield* started;
      const keys = w.keys();
      for (const bad of [{ installationId: 0 }, { repoId: 1.5 }, { requesterId: "" }]) {
        const named = { ...job, ...bad };
        expect(yield* queue.status(named), JSON.stringify(bad)).toBeUndefined();
        expect(yield* queue.result(named, 1)).toEqual(NONE);
        yield* queue.ack(named, 1);
        const started = yield* Effect.exit(queue.start({ ...request, ...bad }));
        expect(started).toEqual(Exit.fail(new JR.InvalidRequest({ reason: "who asked" })));
      }
      expect(w.keys()).toEqual(keys);
    }),
  );

  it("is built only with a tag a request may carry", () => {
    const w = world();
    expect(() => F.make("", w.runners)).toThrow();
    expect(() => F.make("t".repeat(J.TAG_MAX + 1), w.runners)).toThrow();
    expect(F.make("review", w.runners).tag).toBe("review");
  });
});
