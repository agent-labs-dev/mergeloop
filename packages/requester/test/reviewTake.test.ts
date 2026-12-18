// The review requester's take of a delivered review or answer, over real runners reached through
// the review's front (`memoryRunners`), the job program's report scripted at the runner's port for
// it (`handed`): started through the front, run to its result, read through the front, handed to
// the review worker's store as `review.ts` decides it came to, and acked once taken.
import { describe, expect, it } from "@effect/vitest";
import { Review } from "@mergeloop/core";
import type { SandboxJob } from "@mergeloop/queue";
import { type Delivered as D, Front, JobRunner, type Runner, Sender } from "@mergeloop/sandbox";
import { memoryRunners } from "@mergeloop/sandbox/testing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { harness, PR } from "../../sandbox/test/support/custodyHarness.ts";
import { consumer, dispatch } from "../src/consumer.ts";
import type { Delivered } from "../src/contract.ts";
import { fixRequest, REQUESTER_TAG } from "../src/request.ts";
import {
  type AnswerEnded,
  answerEnded,
  answerRequest,
  type Built,
  type Named,
  REVIEW_TAG,
  type ReviewAsk,
  type ReviewEnded,
  reviewEnded,
  reviewRequest,
} from "../src/review.ts";
import { type ReviewStore, reviewConsumer, reviewTake } from "../src/reviewTake.ts";
import { fixJob, PLACE, settings, TRUNK_SHA } from "./support.ts";

type Real = {
  readonly h: ReturnType<typeof harness>;
  readonly runner: Effect.Success<ReturnType<typeof JobRunner.make>>;
};

const caller = { attempt: 1, run: 1 };
/** The repo the runners' GitHub shows, and its PR. */
const HERE = { ...PLACE, repoId: PR.baseRepoId };

/** Real runners by key; what each job's program hands back at done, by its requester id. */
const world = () => {
  const real = new Map<string, Real>();
  const programs = new Map<string, D.Handed>();
  const w = memoryRunners((key) =>
    Effect.suspend(() => {
      const h = harness();
      const ports = {
        ...h.ports,
        handed: (job: Runner.Job) => programs.get(job.request.requesterId) ?? null,
      };
      return Effect.map(JobRunner.make(h.storage, h.alarm, ports), (runner) => {
        real.set(key, { h, runner });
        return runner;
      });
    }),
  );
  return {
    real,
    programs,
    queue: Front.make(REQUESTER_TAG, w.runners),
    review: Front.make(REVIEW_TAG, w.runners),
  };
};

const finding = Schema.decodeUnknownSync(Review.Finding)({
  id: "f1",
  title: "Retry loop has no cap",
  file: "src/retry.ts",
  line: 42,
  confidence: 90,
  lean: "change",
  finding: "The loop retries forever.",
});

const ask = (): ReviewAsk => ({
  place: HERE,
  repo: PR.baseFullName,
  pr: PR.number,
  review: 12,
  attempt: 1,
  head: PR.headSha,
  trunk: "main",
  onto: TRUNK_SHA,
  below: null,
  fork: false,
  settings: settings({ model: "claude-x" }),
  onPlan: false,
  depth: "standard",
  since: null,
  reviewed: null,
  answered: [],
  sentBack: [],
  files: 9,
});

const made = (b: Built): Front.Asked => {
  if (b._tag !== "Request") throw new Error(b.why);
  return b.request;
};
const REVIEW = made(reviewRequest(ask()));
const ANSWER = made(
  answerRequest({ ...ask(), question: "q1", finding, text: "why?", sentBack: false }),
);
const DONE = { outcome: { type: "done" as const }, events: [] };
const OUTPUT = { summary: "Nothing holds it.", findings: [] };

/**
 * The review worker's store, faked as the port's contract has it: each call one step, which keeps
 * the delivery's spend and events once per attempt, then concludes the attempt if it is still
 * awaited.
 */
const fakeStore = () => {
  const open = new Set<string>();
  const concluded: Array<[Named, ReviewEnded | AnswerEnded]> = [];
  /** What each attempt spent and told, by its requester id and attempt: kept once. */
  const kept = new Map<string, Pick<Delivered, "metered" | "ran">>();
  const failing = { reviewed: 0, answered: 0 };
  const key = (n: Named) => JSON.stringify(n);
  const take =
    (kind: "reviewed" | "answered") => (n: Named, ended: ReviewEnded | AnswerEnded, d: Delivered) =>
      Effect.suspend(() => {
        if (failing[kind] > 0) {
          failing[kind] -= 1;
          return Effect.fail("the repo's object is down");
        }
        const at = `${d.who.requesterId}:${d.attempt}`;
        if (!kept.has(at)) kept.set(at, { metered: d.metered, ran: d.ran });
        if (!open.delete(key(n))) return Effect.succeed("not awaited" as const);
        concluded.push([n, ended]);
        return Effect.succeed("concluded" as const);
      });
  const store: ReviewStore = { reviewed: take("reviewed"), answered: take("answered") };
  return {
    store,
    concluded,
    kept,
    wait: (n: Named) => open.add(key(n)),
    failNext: (kind: "reviewed" | "answered") => {
      failing[kind] += 1;
    },
  };
};

const REVIEW_NAMED: Named = { kind: "review", pr: PR.number, review: 12, attempt: 1 };
const ANSWER_NAMED: Named = {
  kind: "answer",
  pr: PR.number,
  review: 12,
  question: "q1",
  attempt: 1,
};

/** `request` started through the review's front and run to its result: the runner, and its message. */
const run = (w: ReturnType<typeof world>, request: Front.Asked, handed: D.Handed | null) =>
  Effect.gen(function* () {
    if (handed !== null) w.programs.set(request.requesterId, handed);
    expect(yield* w.review.start(request)).toMatchObject({ _tag: "Accepted" });
    const real = [...w.real.values()].at(-1) as Real;
    yield* real.runner.spec(caller);
    yield* real.runner.done(caller);
    yield* real.runner.settled;
    const job = Front.jobOf({ ...request, requesterTag: REVIEW_TAG });
    expect((yield* w.review.status(job))?.state).toBe("Notifying");
    return { real, job, text: Sender.encode(Sender.messageOf(real.h.s.job as Runner.Job)) };
  });

/** The delivery as the runner tells it, for what `review.ts` decides of it. */
const told = (w: ReturnType<typeof world>, job: Front.JobOf) =>
  Effect.map(w.review.result(job, 1), (t) => (t as { delivered: Delivered }).delivered);

describe("the review requester's take of a delivered attempt", () => {
  it.effect("a review: read through its front, handed to the store as it came to, and acked", () =>
    Effect.gen(function* () {
      const w = world();
      const s = fakeStore();
      s.wait(REVIEW_NAMED);
      const { job, text } = yield* run(w, REVIEW, { result: DONE, review: OUTPUT });
      const consume = dispatch([reviewConsumer({ place: HERE, runner: w.review, store: s.store })]);
      const d = yield* told(w, job);
      expect(yield* consume(text)).toBe("acked");
      expect(s.concluded).toEqual([[REVIEW_NAMED, { kind: "reviewed", output: OUTPUT }]]);
      expect(s.concluded[0]?.[1]).toEqual(reviewEnded(d));
      expect((yield* w.review.status(job))?.state).toBe("Delivered");
      expect([...s.kept.keys()]).toEqual(["r/5/12/1:1"]);
      // A copy of the message: the store no longer awaits it, so it is dropped, and acked again.
      expect(yield* consume(text)).toBe("acked");
      expect([s.concluded.length, s.kept.size]).toEqual([1, 1]);
    }),
  );

  it.effect("an answer: handed to the store as it came to, and acked", () =>
    Effect.gen(function* () {
      const w = world();
      const s = fakeStore();
      s.wait(ANSWER_NAMED);
      const { job, text } = yield* run(w, ANSWER, { result: DONE, answer: "Because it can." });
      const consume = dispatch([reviewConsumer({ place: HERE, runner: w.review, store: s.store })]);
      expect(yield* consume(text)).toBe("acked");
      expect(s.concluded).toEqual([[ANSWER_NAMED, { kind: "answered", text: "Because it can." }]]);
      expect(s.concluded[0]?.[1]).toEqual(answerEnded(yield* told(w, job)));
      expect((yield* w.review.status(job))?.state).toBe("Delivered");
    }),
  );

  it.effect(
    "an attempt the review gave up on keeps its spend and is acked, the store not concluding it",
    () =>
      Effect.gen(function* () {
        const w = world();
        const s = fakeStore();
        const { job, text } = yield* run(w, REVIEW, { result: DONE, review: OUTPUT });
        const consume = dispatch([
          reviewConsumer({ place: HERE, runner: w.review, store: s.store }),
        ]);
        const d = yield* told(w, job);
        expect(yield* consume(text)).toBe("acked");
        expect(s.concluded).toEqual([]);
        expect(s.kept.get("r/5/12/1:1")).toEqual({ metered: d.metered, ran: d.ran });
        expect((yield* w.review.status(job))?.state).toBe("Delivered");
      }),
  );

  it.effect("two copies at once conclude it once, and both are acked", () =>
    Effect.gen(function* () {
      const w = world();
      const s = fakeStore();
      s.wait(REVIEW_NAMED);
      const { text } = yield* run(w, REVIEW, { result: DONE, review: OUTPUT });
      const consume = dispatch([reviewConsumer({ place: HERE, runner: w.review, store: s.store })]);
      const both = yield* Effect.all([consume(text), consume(text)], { concurrency: 2 });
      expect(both).toEqual(["acked", "acked"]);
      expect([s.concluded.length, s.kept.size]).toEqual([1, 1]);
    }),
  );

  it.effect(
    "told before its attempt is awaited, it is acked with its spend kept and never concluded",
    () =>
      Effect.gen(function* () {
        // The take's half: the store answers it is not awaited. The store's half, recording the
        // attempt as awaited before the job is started, is on the port: here it was not.
        const w = world();
        const s = fakeStore();
        const { text } = yield* run(w, REVIEW, { result: DONE, review: OUTPUT });
        const consume = dispatch([
          reviewConsumer({ place: HERE, runner: w.review, store: s.store }),
        ]);
        expect(yield* consume(text)).toBe("acked");
        s.wait(REVIEW_NAMED);
        expect([s.concluded, s.kept.size]).toEqual([[], 1]);
      }),
  );

  for (const kind of ["reviewed", "answered"] as const)
    it.effect(`a store that fails as ${kind} fails the take: not acked, and the next is`, () =>
      Effect.gen(function* () {
        const w = world();
        const s = fakeStore();
        const named = kind === "reviewed" ? REVIEW_NAMED : ANSWER_NAMED;
        s.wait(named);
        s.failNext(kind);
        const { job, text } = yield* run(
          w,
          kind === "reviewed" ? REVIEW : ANSWER,
          kind === "reviewed" ? { result: DONE, review: OUTPUT } : { result: DONE, answer: "a" },
        );
        const consume = dispatch([
          reviewConsumer({ place: HERE, runner: w.review, store: s.store }),
        ]);
        expect(Exit.isFailure(yield* Effect.exit(consume(text)))).toBe(true);
        expect((yield* w.review.status(job))?.state).toBe("Notifying");
        expect(yield* consume(text)).toBe("acked");
        expect(s.concluded.map(([n]) => n)).toEqual([named]);
      }),
    );

  it.effect("not told, or unreadable: by the queue's own rules, the store never asked", () =>
    Effect.gen(function* () {
      const w = world();
      const s = fakeStore();
      s.wait(REVIEW_NAMED);
      const consume = dispatch([reviewConsumer({ place: HERE, runner: w.review, store: s.store })]);
      // Not told yet: left.
      expect(yield* w.review.start(REVIEW)).toMatchObject({ _tag: "Accepted" });
      const real = [...w.real.values()].at(-1) as Real;
      yield* real.runner.spec(caller);
      const early = Sender.encode(Sender.messageOf(real.h.s.job as Runner.Job));
      expect(yield* consume(early)).toBe("left");
      // Unreadable: its done names a part the runner's store does not hold.
      yield* real.runner.upload(caller, "result.json", 2, { cancel: Effect.void });
      yield* real.runner.done(caller);
      yield* real.runner.settled;
      const exit = yield* Effect.exit(consume(early));
      expect(exit).toEqual(
        Exit.fail(new JobRunner.DeliveryUnreadable({ part: "1/1/result.json/0" })),
      );
      expect(s.concluded).toEqual([]);
    }),
  );

  it.effect(
    "a job not the review's is not taken: another place's dropped, another task's left",
    () =>
      Effect.gen(function* () {
        const w = world();
        const s = fakeStore();
        s.wait(REVIEW_NAMED);
        const consume = dispatch([
          reviewConsumer({ place: HERE, runner: w.review, store: s.store }),
        ]);
        // An id of a review on an answer's task: told, but not what its id names.
        const odd = { ...ANSWER, requesterId: "r/5/12/1" } as Front.Asked;
        const { text } = yield* run(w, odd, { result: DONE, answer: "a" });
        expect(yield* consume(text)).toBe("left");
        const m = Sender.decode(text) as Sender.Message;
        for (const other of [{ installationId: 8 }, { repoId: 71 }, { requesterId: "q/1/1/0" }])
          expect(yield* consume(Sender.encode({ ...m, who: { ...m.who, ...other } }))).toBe(
            "dropped",
          );
        expect(s.concluded).toEqual([]);
      }),
  );

  it("is built over the review's front alone", () => {
    const w = world();
    expect(() => reviewTake({ place: HERE, runner: w.queue, store: fakeStore().store })).toThrow();
  });
});

describe("both requesters' consumers on one queue", () => {
  it.effect("each message reaches only its own requester", () =>
    Effect.gen(function* () {
      const w = world();
      const s = fakeStore();
      s.wait(REVIEW_NAMED);
      const review = yield* run(w, REVIEW, { result: DONE, review: OUTPUT });
      // A queue fix of the same repo, through the queue's front, stopped there: told `Cancelled`.
      const fix = fixRequest(HERE, fixHere(), false);
      expect(yield* w.queue.start(fix)).toMatchObject({ _tag: "Accepted" });
      const fixReal = [...w.real.values()].at(-1) as Real;
      yield* fixReal.runner.spec(caller);
      const fixJob_ = Front.jobOf({ ...fix, requesterTag: REQUESTER_TAG });
      yield* w.queue.cancel(fixJob_, (yield* w.queue.status(fixJob_))?.digest ?? "");
      yield* fixReal.runner.settled;
      const fixText = Sender.encode(Sender.messageOf(fixReal.h.s.job as Runner.Job));
      const queued: Array<string> = [];
      const consume = dispatch([
        consumer({
          runner: w.queue,
          delivered: (d) =>
            Effect.as(
              Effect.sync(() => queued.push(d.who.requesterId)),
              "ack" as const,
            ),
          started: () => true,
        }),
        reviewConsumer({ place: HERE, runner: w.review, store: s.store }),
      ]);
      expect(yield* consume(review.text)).toBe("acked");
      expect([s.concluded.length, queued]).toEqual([1, []]);
      expect(yield* consume(fixText)).toBe("acked");
      expect([s.concluded.length, queued]).toEqual([1, [fix.requesterId]]);
    }),
  );
});

/** A fix job on the runners' PR. */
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
