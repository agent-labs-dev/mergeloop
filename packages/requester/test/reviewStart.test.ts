// The review requester's start of a run (`reviewStarts`), a review's and an answer's alike, over
// the fake runner reached through the review's front. The runner is asked first whether it holds
// the attempt: held, the start attaches, counting and sending nothing; where it cannot say while
// the attempt is awaited, not yet, nothing taken back. Only where it holds none is the run
// counted, then recorded as awaited, then sent (`askCounted`). Each ending of a start, and a cut
// after the count, the record, the send and the runner's acceptance, replayed: one run, one count.
import { describe, expect, it } from "@effect/vitest";
import { Review } from "@mergeloop/core";
import { PR } from "@mergeloop/sandbox/testing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { runKeyOf } from "../src/request.ts";
import { type Named, REVIEW_TAG, type ReviewAsk, reviewIdOf } from "../src/review.ts";
import { reviewStarts } from "../src/reviewStart.ts";
import { FakeRunner } from "./fakeRunner.ts";
import { PLACE, settings, TRUNK_SHA } from "./support.ts";

const HERE = { ...PLACE, repoId: PR.baseRepoId };
const NODE = "R_node";

const ask = (o: Partial<ReviewAsk> = {}): ReviewAsk => ({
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
  ...o,
});
const finding = Schema.decodeUnknownSync(Review.Finding)({
  id: "f1",
  title: "Retry loop has no cap",
  file: "src/retry.ts",
  line: 42,
  confidence: 90,
  lean: "change",
  finding: "The loop retries forever.",
});

/** A review's start and an answer's, and the attempt each is of. */
const KINDS = {
  review: {
    named: { kind: "review", pr: PR.number, review: 12, attempt: 1 } as Named,
    start: (s: ReturnType<typeof reviewStarts>, o: Partial<ReviewAsk> = {}) =>
      s.review(ask(o), false),
  },
  answer: {
    named: { kind: "answer", pr: PR.number, review: 12, question: "q1", attempt: 1 } as Named,
    start: (s: ReturnType<typeof reviewStarts>, o: Partial<ReviewAsk> = {}) =>
      s.answer({ ...ask(o), question: "q1", finding, text: "why?", sentBack: false }, false),
  },
} as const;

/** The starts over the fake runner; what is counted and recorded as awaited, as billing has it. */
const world = (kind: keyof typeof KINDS) => {
  const runner = new FakeRunner([], REVIEW_TAG);
  const { named } = KINDS[kind];
  const rid = reviewIdOf(named);
  const key = runKeyOf(NODE, rid);
  const o = { awaitedFails: false, countFails: false, takeBackFails: false };
  /** The counts that stand, by key, as billing counts once per key. */
  const standing = new Set<string>();
  const counted: Array<string> = [];
  const back: Array<string> = [];
  const awaited = new Map<string, string>();
  const steps: Array<string> = [];
  const sent = () => runner.calls.filter((c) => c.startsWith("start")).length;
  const starts = reviewStarts({
    runner: runner.port,
    runs: {
      counted: (run) =>
        o.countFails
          ? Effect.fail(new Error("the plan's store is down"))
          : Effect.sync(() => {
              counted.push(run);
              standing.add(run);
              steps.push(`counted sent=${sent()}`);
            }),
      takenBack: (run, _, why) =>
        o.takeBackFails
          ? Effect.fail(new Error("the plan's store is down"))
          : Effect.sync(() => {
              back.push(`${run} ${why}`);
              standing.delete(run);
            }),
    },
    repoNodeId: Effect.succeed(NODE),
    awaited: (n, requesterId) =>
      o.awaitedFails
        ? Effect.fail(new Error("the review's row cannot be written"))
        : Effect.sync(() => {
            if (requesterId === undefined) awaited.delete(JSON.stringify(n));
            else awaited.set(JSON.stringify(n), requesterId);
            steps.push(`awaited ${requesterId ?? "none"} sent=${sent()}`);
          }),
    isAwaited: (n) => Effect.sync(() => awaited.has(JSON.stringify(n))),
  });
  const start = (a: Partial<ReviewAsk> = {}) => Effect.runPromiseExit(KINDS[kind].start(starts, a));
  const isAwaited = () => awaited.has(JSON.stringify(named));
  return { runner, o, standing, counted, back, steps, start, rid, key, isAwaited };
};

const notYet = (exit: Exit.Exit<unknown, unknown>) =>
  JSON.stringify(exit).includes("SandboxNotYet");

for (const kind of ["review", "answer"] as const)
  describe(`${kind}'s run, started`, () => {
    it("is counted, then recorded as awaited, then sent, by its run's key", async () => {
      const w = world(kind);
      expect(Exit.isSuccess(await w.start())).toBe(true);
      expect(w.steps).toEqual(["counted sent=0", `awaited ${w.rid} sent=0`]);
      expect([w.counted, w.runner.began, w.isAwaited()]).toEqual([[w.key], 1, true]);
    });

    it("takes its count back, awaited no more, where it certainly never began", async () => {
      for (const how of [
        "at capacity",
        "GitHub unavailable",
        "refused as a request",
        "not found",
      ]) {
        const w = world(kind);
        if (how === "at capacity") w.runner.refusing = "AtCapacity";
        if (how === "GitHub unavailable") w.runner.refusing = "GitHubUnavailable";
        w.runner.invalid = how === "refused as a request";
        w.runner.startsUnreached = how === "not found";
        expect(Exit.isFailure(await w.start()), how).toBe(true);
        expect([w.back, [...w.standing], w.isAwaited()], how).toEqual([
          [`${w.key} refused`],
          [],
          false,
        ]);
      }
    });

    it("keeps its count and its record where the take-back fails", async () => {
      const w = world(kind);
      w.runner.refusing = "AtCapacity";
      w.o.takeBackFails = true;
      expect(Exit.isFailure(await w.start())).toBe(true);
      expect([[...w.standing], w.isAwaited()]).toEqual([[w.key], true]);
    });

    it("asks nothing for a request the runner would not take, nor for a runner never asked that cannot be reached", async () => {
      // A plan for another provider's model is none the runner takes.
      const unbuildable = world(kind);
      const exit = await unbuildable.start({ onPlan: true });
      expect(JSON.stringify(exit)).toContain("not what the job runner takes");
      const down = world(kind);
      down.runner.down = true;
      expect(JSON.stringify(await down.start())).toContain("RunnerUnavailable");
      for (const w of [unbuildable, down])
        expect([w.counted, w.steps, w.runner.calls.filter((c) => c.startsWith("start"))]).toEqual([
          [],
          [],
          [],
        ]);
    });

    it("fails, never throws, on what is no request at all", async () => {
      const w = world(kind);
      const exit = await w.start({ attempt: -1 });
      expect(Exit.isFailure(exit)).toBe(true);
      expect(w.counted).toEqual([]);
    });

    it("asks nothing where it cannot be counted, and takes its count back where its record cannot be written", async () => {
      const uncounted = world(kind);
      uncounted.o.countFails = true;
      expect(Exit.isFailure(await uncounted.start())).toBe(true);
      const unrecorded = world(kind);
      unrecorded.o.awaitedFails = true;
      expect(Exit.isFailure(await unrecorded.start())).toBe(true);
      expect([unrecorded.back, [...unrecorded.standing]]).toEqual([
        [`${unrecorded.key} refused`],
        [],
      ]);
      for (const w of [uncounted, unrecorded])
        expect(w.runner.calls.filter((c) => c.startsWith("start"))).toEqual([]);
    });

    it("cut after its record, never reached: asked again under its id, one run, never taken back", async () => {
      const w = world(kind);
      w.runner.startsLost = 1;
      expect(notYet(await w.start())).toBe(true);
      expect(Exit.isSuccess(await w.start())).toBe(true);
      expect([w.back, [...w.standing], w.runner.began, w.isAwaited()]).toEqual([
        [],
        [w.key],
        1,
        true,
      ]);
    });

    it("cut after the runner took it, its answer lost: attached, counted and sent once", async () => {
      const w = world(kind);
      w.runner.answersLost = true;
      expect(notYet(await w.start())).toBe(true);
      w.runner.answersLost = false;
      expect(Exit.isSuccess(await w.start())).toBe(true);
      expect([w.counted, w.runner.began, w.back]).toEqual([[w.key], 1, []]);
    });

    it("its answer lost, then the runner out of reach: not yet, its count and its record kept", async () => {
      const w = world(kind);
      w.runner.answersLost = true;
      expect(notYet(await w.start())).toBe(true);
      w.runner.answersLost = false;
      w.runner.down = true;
      expect(notYet(await w.start())).toBe(true);
      expect([[...w.standing], w.isAwaited(), w.runner.began, w.back]).toEqual([
        [w.key],
        true,
        1,
        [],
      ]);
      // Reached again: it attaches to the run, counting nothing more.
      w.runner.down = false;
      expect(Exit.isSuccess(await w.start())).toBe(true);
      expect([w.counted, w.runner.began]).toEqual([[w.key], 1]);
    });

    it("its answer lost, then its record unwritable: attached, its count kept", async () => {
      const w = world(kind);
      w.runner.answersLost = true;
      expect(notYet(await w.start())).toBe(true);
      w.runner.answersLost = false;
      w.o.awaitedFails = true;
      expect(Exit.isSuccess(await w.start())).toBe(true);
      expect([[...w.standing], w.back, w.runner.began, w.isAwaited()]).toEqual([
        [w.key],
        [],
        1,
        true,
      ]);
    });

    it("still being taken: not yet, its count kept, nothing asked twice", async () => {
      const w = world(kind);
      w.runner.startsIn = "Accepting";
      expect(notYet(await w.start())).toBe(true);
      expect(notYet(await w.start())).toBe(true);
      expect([w.counted, w.runner.began, w.back]).toEqual([[w.key], 1, []]);
    });
  });

describe("a review's starts", () => {
  it("are the review's alone: built over another front, they refuse", () => {
    expect(() =>
      reviewStarts({
        runner: new FakeRunner([]).port,
        runs: { counted: () => Effect.void, takenBack: () => Effect.void },
        repoNodeId: Effect.succeed(NODE),
        awaited: () => Effect.void,
        isAwaited: () => Effect.succeed(false),
      }),
    ).toThrow();
  });
});
