// The runner's message that a result is told, consumed: over real runners reached through each
// requester's front (`memoryRunners`), as the platform's queue hands each message to the consumer
// of the requester it names. A job is started through the front, told by its runner, its result
// read through the front, handed to the requester, and acked: the runner's own record says so.
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import type { SandboxJob } from "@mergeloop/queue";
import { Front, JobRunner, Runner, Sender } from "@mergeloop/sandbox";
import { memoryRunners } from "@mergeloop/sandbox/testing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { harness, PR } from "../../sandbox/test/support/custodyHarness.ts";
import { requestOf } from "../../sandbox/test/support/request.ts";
import { make } from "../src/adapter.ts";
import { consumer, dispatch } from "../src/consumer.ts";
import type { Delivered, JobOf, RunnerPort, Taken } from "../src/contract.ts";
import { fixRequest, REQUESTER_TAG } from "../src/request.ts";
import { REVIEW_TAG } from "../src/review.ts";
import { FakeRunner } from "./fakeRunner.ts";
import { fixJob, PLACE } from "./support.ts";

type Real = {
  readonly h: ReturnType<typeof harness>;
  readonly runner: Effect.Success<ReturnType<typeof JobRunner.make>>;
};

const caller = { attempt: 1, run: 1 };

/** The repo the runners' GitHub shows, and its PR: the place and the fix's job are of them. */
const HERE = { ...PLACE, repoId: PR.baseRepoId };
const fixHere = () => {
  const j = fixJob({ prHead: PR.headSha }) as Extract<SandboxJob, { task: "fix" }>;
  const [layer] = j.layers;
  if (layer === undefined) throw new Error("no layer");
  return {
    ...j,
    number: PR.number,
    head: PR.headSha,
    layers: [{ ...layer, number: PR.number, headRefName: PR.headRef, headRefOid: PR.headSha }],
  } as Extract<SandboxJob, { task: "fix" }>;
};

/** Real runners, one per key, as the platform's namespace has them, and the two requesters' fronts. */
const world = () => {
  const real = new Map<string, Real>();
  const w = memoryRunners((key) =>
    Effect.suspend(() => {
      const h = harness();
      return Effect.map(JobRunner.make(h.storage, h.alarm, h.ports), (runner) => {
        real.set(key, { h, runner });
        return runner;
      });
    }),
  );
  return {
    real,
    queue: Front.make(REQUESTER_TAG, w.runners),
    review: Front.make(REVIEW_TAG, w.runners),
  };
};

/** The queue's adapter, for whether a job is its own (`started`): nothing else of it is asked. */
const adapterOf = (runner: RunnerPort) => {
  const nothing = () => Effect.die("never asked");
  return make({
    place: HERE,
    repo: Option.getOrThrow(RepoName.parse("o/r")),
    repoNodeId: Effect.succeed("R"),
    runner,
    github: {
      behind: nothing,
      branchRules: nothing,
      branchSha: nothing,
      commitTree: nothing,
      commit: nothing,
    },
    gitData: { createCommit: nothing, forceUpdateBranch: nothing, setTitle: nothing },
    onPlan: nothing,
    hasKey: nothing,
    job: nothing,
    finished: nothing,
    extended: nothing,
    history: { record: nothing, spent: nothing },
  });
};

/** The queue's consumer over `runner`, its hand-overs recorded, each answered by `answer`. */
const queueConsumer = (
  runner: RunnerPort,
  answer: (d: Delivered) => Effect.Effect<Taken, unknown> = () => Effect.succeed("ack"),
) => {
  const handed: Array<Delivered> = [];
  const c = consumer({
    runner,
    delivered: (d) =>
      Effect.andThen(
        Effect.sync(() => handed.push(d)),
        answer(d),
      ),
    started: adapterOf(runner).started,
  });
  return { c, handed };
};

/** `front`, its acks counted: which attempts it was asked to ack. */
const counting = (front: RunnerPort) => {
  const acks: Array<number> = [];
  const counted: RunnerPort = {
    ...front,
    ack: (job, attempt) =>
      Effect.andThen(
        Effect.sync(() => acks.push(attempt)),
        front.ack(job, attempt),
      ),
  };
  return { front: counted, acks };
};

/** A fix of the queue's started through its front: its job, and its runner, real. */
const startFix = (w: ReturnType<typeof world>) =>
  Effect.gen(function* () {
    const request = fixRequest(HERE, fixHere(), false);
    expect(yield* w.queue.start(request)).toMatchObject({ _tag: "Accepted" });
    const real = [...w.real.values()].at(-1) as Real;
    yield* real.runner.spec(caller);
    return { request, job: Front.jobOf({ ...request, requesterTag: REQUESTER_TAG }), real };
  });

/**
 * The runner tells the attempt's result: stopped through its requester's own front (`cancel`), the
 * attempt ends `Cancelled`, which the runner tells. The message its sender sends, as text.
 */
const tell = (front: RunnerPort, job: JobOf, real: Real) =>
  Effect.gen(function* () {
    const status = yield* front.status(job);
    if (status === undefined) throw new Error("no job");
    yield* front.cancel(job, status.digest);
    yield* real.runner.settled;
    return Sender.encode(Sender.messageOf(real.h.s.job as Runner.Job));
  });

describe("a runner's message, consumed by the requester it names", () => {
  it.effect("a job started, told, read through the front, handed over once taken, and acked", () =>
    Effect.gen(function* () {
      const w = world();
      const { request, job, real } = yield* startFix(w);
      const { c, handed } = queueConsumer(w.queue);
      const consume = dispatch([c]);
      const text = yield* tell(w.queue, job, real);
      expect((yield* w.queue.status(job))?.state).toBe("Notifying");
      expect(yield* consume(text)).toBe("acked");
      expect(handed.map((d) => [d.who, d.attempt, d.request.task])).toEqual([
        [{ ...job, requesterTag: REQUESTER_TAG }, 1, "fix"],
      ]);
      expect(handed[0]?.request).toEqual({ ...request, requesterTag: REQUESTER_TAG });
      // The runner's record: acked, it tells it no more.
      expect((yield* w.queue.status(job))?.state).toBe("Delivered");
      // The same message again, a copy the platform hands twice: read again, handed again (the
      // adapter's own record makes a second take change nothing), and acked again.
      expect(yield* consume(text)).toBe("acked");
      expect(handed.length).toBe(2);
    }),
  );

  it.effect("not told yet: left unacked, nothing handed over", () =>
    Effect.gen(function* () {
      const w = world();
      const { job, real } = yield* startFix(w);
      const counted = counting(w.queue);
      const { c, handed } = queueConsumer(counted.front);
      // A message ahead of its result, as a copy out of order would be.
      const text = Sender.encode(Sender.messageOf(real.h.s.job as Runner.Job));
      expect(yield* dispatch([c])(text)).toBe("left");
      expect([handed, counted.acks]).toEqual([[], []]);
      expect((yield* w.queue.status(job))?.state).not.toBe("Delivered");
    }),
  );

  it.effect("no longer kept: gone once purged, or once a later attempt replaced it", () =>
    Effect.gen(function* () {
      const w = world();
      const { job, real } = yield* startFix(w);
      const { c, handed } = queueConsumer(w.queue);
      const consume = dispatch([c]);
      const text = yield* tell(w.queue, job, real);
      expect(yield* consume(text)).toBe("acked");
      yield* TestClock.adjust(Runner.PURGE_AFTER_MS);
      yield* real.runner.alarm;
      yield* real.runner.settled;
      expect(real.h.s.job).toBeUndefined();
      const counted = counting(w.queue);
      const after = queueConsumer(counted.front);
      expect(yield* dispatch([after.c])(text)).toBe("gone");
      expect([handed.length, after.handed, counted.acks]).toEqual([1, [], []]);
      // A message of attempt 1 after a later attempt began: gone, as the runner keeps no result of it.
      const later = world();
      const fix = yield* startFix(later);
      const old = yield* tell(later.queue, fix.job, fix.real);
      fix.real.h.s.job = { ...(fix.real.h.s.job as Runner.Job), attempt: 2 };
      fix.real.h.s.last = 2;
      const laterCounted = counting(later.queue);
      const second = queueConsumer(laterCounted.front);
      expect(yield* dispatch([second.c])(old)).toBe("gone");
      expect([second.handed, laterCounted.acks]).toEqual([[], []]);
    }),
  );

  it.effect(
    "a delivery the runner cannot read whole fails the take: nothing handed, nothing acked",
    () =>
      Effect.gen(function* () {
        const w = world();
        // A review's job of the review's requester, through its own front: its done names a part
        // the runner's store does not hold.
        const { requesterTag: _, ...request } = requestOf("review", { requesterId: "r/5/12/1" });
        expect(yield* w.review.start(request)).toMatchObject({ _tag: "Accepted" });
        const real = [...w.real.values()].at(-1) as Real;
        yield* real.runner.spec(caller);
        yield* real.runner.upload(caller, "result.json", 2, { cancel: Effect.void });
        yield* real.runner.done(caller);
        yield* real.runner.settled;
        const text = Sender.encode(Sender.messageOf(real.h.s.job as Runner.Job));
        const handed: Array<Delivered> = [];
        const reviews = consumer({
          runner: w.review,
          delivered: (d) =>
            Effect.as(
              Effect.sync(() => handed.push(d)),
              "ack" as const,
            ),
          started: () => true,
        });
        const exit = yield* Effect.exit(dispatch([reviews])(text));
        expect(exit).toEqual(
          Exit.fail(new JobRunner.DeliveryUnreadable({ part: "1/1/result.json/0" })),
        );
        expect(handed).toEqual([]);
        const job = Front.jobOf({ ...request, requesterTag: REVIEW_TAG });
        expect((yield* w.review.status(job))?.state).toBe("Notifying");
      }),
  );

  it.effect("a hand-over that fails, or one left for later, is not acked: the next is", () =>
    Effect.gen(function* () {
      const w = world();
      const { job, real } = yield* startFix(w);
      const text = yield* tell(w.queue, job, real);
      const answers: Array<Effect.Effect<Taken, unknown>> = [
        Effect.fail("the queue's object is down"),
        Effect.succeed("leave"),
        Effect.succeed("ack"),
      ];
      const { c, handed } = queueConsumer(w.queue, () => answers.shift() as Effect.Effect<Taken>);
      const consume = dispatch([c]);
      expect(Exit.isFailure(yield* Effect.exit(consume(text)))).toBe(true);
      expect((yield* w.queue.status(job))?.state).toBe("Notifying");
      expect(yield* consume(text)).toBe("left");
      expect((yield* w.queue.status(job))?.state).toBe("Notifying");
      expect(yield* consume(text)).toBe("acked");
      expect((yield* w.queue.status(job))?.state).toBe("Delivered");
      expect(handed.length).toBe(3);
    }),
  );

  it.effect("a job this requester never asked for is dropped, and the runner is not asked", () =>
    Effect.gen(function* () {
      const w = world();
      const { job, real } = yield* startFix(w);
      const text = yield* tell(w.queue, job, real);
      const fake = new FakeRunner();
      const { c, handed } = queueConsumer(fake.port);
      const consume = dispatch([c]);
      const who = { ...job, requesterTag: REQUESTER_TAG };
      for (const other of [
        { installationId: HERE.installationId + 1 },
        { repoId: HERE.repoId + 1 },
        { requesterId: "r/7/12/1" },
      ])
        expect(yield* consume(Sender.encode({ who: { ...who, ...other }, attempt: 1 }))).toBe(
          "dropped",
        );
      // Text that is no message of the runner's: dropped.
      for (const bad of ["", "{}", "not json", JSON.stringify({ who, attempt: 1, more: 1 })])
        expect(yield* consume(bad)).toBe("dropped");
      expect([handed, fake.calls]).toEqual([[], []]);
      // The real message reaches the real runner only through its own front.
      expect(text).toContain(REQUESTER_TAG);
    }),
  );
});

describe("the messages of every requester, on one queue", () => {
  it.effect("each is handed to the consumer of the requester it names, and to no other", () =>
    Effect.gen(function* () {
      const w = world();
      const fix = yield* startFix(w);
      const fixText = yield* tell(w.queue, fix.job, fix.real);
      // The review's own job, started through its own front, of the same installation and repo.
      const { requesterTag: _, ...asReview } = requestOf("review", { requesterId: "r/5/12/1" });
      expect(yield* w.review.start(asReview)).toMatchObject({ _tag: "Accepted" });
      const reviewReal = [...w.real.values()].at(-1) as Real;
      yield* reviewReal.runner.spec(caller);
      const reviewText = yield* tell(
        w.review,
        Front.jobOf({ ...asReview, requesterTag: REVIEW_TAG }),
        reviewReal,
      );
      const queue = queueConsumer(w.queue);
      const reviews: Array<string> = [];
      const reviewConsumer = consumer({
        runner: w.review,
        delivered: (d) =>
          Effect.as(
            Effect.sync(() => reviews.push(d.who.requesterId)),
            "ack",
          ),
        started: (who) => who.requesterId.startsWith("r/"),
      });
      const consume = dispatch([queue.c, reviewConsumer]);
      expect(yield* consume(reviewText)).toBe("acked");
      expect([reviews, queue.handed]).toEqual([["r/5/12/1"], []]);
      expect(yield* consume(fixText)).toBe("acked");
      expect(queue.handed.map((d) => d.who.requesterTag)).toEqual([REQUESTER_TAG]);
      expect(reviews).toEqual(["r/5/12/1"]);
      // A tag no requester has: dropped, no consumer asked.
      const stray = JSON.parse(fixText) as Sender.Message;
      expect(
        yield* consume(Sender.encode({ ...stray, who: { ...stray.who, requesterTag: "deploy" } })),
      ).toBe("dropped");
      expect([reviews.length, queue.handed.length]).toEqual([1, 1]);
    }),
  );

  it.effect(
    "a consumer handed another requester's message drops it: its front cannot reach it",
    () =>
      Effect.gen(function* () {
        const w = world();
        const fix = yield* startFix(w);
        const text = yield* tell(w.queue, fix.job, fix.real);
        const message = Sender.decode(text) as Sender.Message;
        // The review's consumer, handed the queue's message by mistake: dropped, never read.
        const reviewConsumer = consumer({
          runner: w.review,
          delivered: () => Effect.die("never handed"),
          started: () => true,
        });
        expect(yield* reviewConsumer.consume(message)).toBe("dropped");
        // Even past that check, the review's front reads the queue's job as never begun.
        expect(yield* w.review.result(fix.job, 1)).toEqual({ _tag: "None" });
        expect((yield* w.queue.status(fix.job))?.state).toBe("Notifying");
      }),
  );

  it("two consumers of one requester are refused", () => {
    const w = world();
    const a = queueConsumer(w.queue).c;
    expect(() => dispatch([a, a])).toThrow("two consumers of the requester queue");
  });
});
