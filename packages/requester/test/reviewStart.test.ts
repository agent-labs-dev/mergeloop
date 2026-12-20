// The review requester's start of a run (`reviewStarts`), a review's and an answer's alike, over
// the fake runner reached through the review's front. The runner is asked first whether it holds
// the attempt: held, the start attaches, counting and sending nothing; where it cannot say while
// the attempt is awaited, not yet, nothing taken back. Only where it holds none is the run
// counted, then recorded as awaited, then sent (`askCounted`). Each ending of a start, and a cut
// after the count, the record, the send and the runner's acceptance, replayed: one run, one count.
import { describe, expect, it } from "@effect/vitest";
import { Review } from "@mergeloop/core";
import { Job } from "@mergeloop/sandbox";
import { PR } from "@mergeloop/sandbox/testing";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { runKeyOf } from "../src/request.ts";
import { type Named, REVIEW_TAG, type ReviewAsk, reviewIdOf } from "../src/review.ts";
import { EARLIER_ATTEMPT_KEPT, RUNNER_GAVE_UP, reviewStarts } from "../src/reviewStart.ts";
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
    start: (s: ReturnType<typeof reviewStarts>, o: Partial<ReviewAsk> = {}, isPrivate = false) =>
      s.review(ask(o), isPrivate),
  },
  answer: {
    named: { kind: "answer", pr: PR.number, review: 12, question: "q1", attempt: 1 } as Named,
    start: (s: ReturnType<typeof reviewStarts>, o: Partial<ReviewAsk> = {}, isPrivate = false) =>
      s.answer({ ...ask(o), question: "q1", finding, text: "why?", sentBack: false }, isPrivate),
  },
} as const;

/** The starts over the fake runner; what is counted and recorded as awaited, as billing has it. */
const world = (kind: keyof typeof KINDS) => {
  const runner = new FakeRunner([], REVIEW_TAG);
  const { named } = KINDS[kind];
  const rid = reviewIdOf(named);
  const key = runKeyOf(NODE, rid);
  const o = {
    awaitedFails: false,
    countFails: false,
    takeBackFails: false,
    /** The take-back of this key fails, alone. */
    takeBackFailsOf: undefined as string | undefined,
    forgetFails: false,
    /** Attempts whose claim is over. */
    over: new Set<number>(),
    /** Whether the repository is private, as the start is told. */
    private: false,
  };
  /** The counts that stand, by key, as billing counts once per key. */
  const standing = new Set<string>();
  const counted: Array<string> = [];
  const back: Array<string> = [];
  const awaited = new Map<string, string>();
  /** Attempts concluded with nothing delivered, as the store keeps them. */
  const concluded: Array<string> = [];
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
      takenBack: (run, isPrivate, why) =>
        o.takeBackFails || o.takeBackFailsOf === run
          ? Effect.fail(new Error("the plan's store is down"))
          : Effect.sync(() => {
              back.push(`${run} ${why}${isPrivate ? " private" : ""}`);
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
    // The same run's attempts awaited: its review's, or its question's.
    awaiting: (n) =>
      Effect.sync(() =>
        [...awaited.keys()]
          .map((k) => JSON.parse(k) as Named)
          .filter((e) => JSON.stringify({ ...e, attempt: n.attempt }) === JSON.stringify(n))
          // This attempt among them: the start keeps it out of the earlier ones itself.
          .sort((a, b) => a.attempt - b.attempt),
      ),
    forgotten: (e) =>
      o.forgetFails
        ? Effect.fail(new Error("the review's row cannot be written"))
        : Effect.sync(() => {
            awaited.delete(JSON.stringify(e));
            steps.push(`forgot ${reviewIdOf(e)}`);
          }),
    holds: (n) => Effect.sync(() => !o.over.has(n.attempt)),
    concluded: (n) =>
      Effect.sync(() => {
        awaited.delete(JSON.stringify(n));
        concluded.push(reviewIdOf(n));
      }),
  });
  const start = (a: Partial<ReviewAsk> = {}) =>
    Effect.runPromiseExit(KINDS[kind].start(starts, a, o.private));
  const isAwaited = (n: Named = named) => awaited.has(JSON.stringify(n));
  /** Attempt `attempt` of the same run: its name, and its key. */
  const of = (attempt: number) => {
    const n = { ...named, attempt } as Named;
    return { named: n, key: runKeyOf(NODE, reviewIdOf(n)) };
  };
  /** Attempt `attempt` counted and recorded as awaited, its send never having reached the runner. */
  const seed = (attempt: number) => {
    const n = of(attempt);
    awaited.set(JSON.stringify(n.named), reviewIdOf(n.named));
    counted.push(n.key);
    standing.add(n.key);
  };
  return {
    runner,
    o,
    standing,
    counted,
    back,
    concluded,
    steps,
    start,
    rid,
    key,
    isAwaited,
    of,
    seed,
  };
};

/** The runner holding `named`'s run as it holds `like`, given up telling it. */
const givenUp = async (runner: FakeRunner, like: ReturnType<typeof onlyRun>, named: Named) => {
  const key = await Effect.runPromise(
    Job.keyOf({
      requesterTag: REVIEW_TAG,
      installationId: HERE.installationId,
      repoId: HERE.repoId,
      requesterId: reviewIdOf(named),
    }),
  );
  runner.held.set(key, { ...like, key, state: "Undeliverable" });
};

/** The one run the fake runner holds. */
const onlyRun = (runner: FakeRunner) => {
  const [held, ...more] = runner.held.values();
  if (held === undefined || more.length > 0) throw new Error("not one run held");
  return held;
};

const notYet = (exit: Exit.Exit<unknown, unknown>) =>
  JSON.stringify(exit).includes("SandboxNotYet");

for (const kind of ["review", "answer"] as const)
  describe(`${kind}'s run, started`, () => {
    it("is recorded as awaited, then counted, then sent, by its run's key", async () => {
      const w = world(kind);
      expect(Exit.isSuccess(await w.start())).toBe(true);
      expect(w.steps).toEqual([`awaited ${w.rid} sent=0`, "counted sent=0"]);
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

    it("counts nothing where its record cannot be written, and forgets its record where it cannot be counted", async () => {
      const uncounted = world(kind);
      uncounted.o.countFails = true;
      expect(Exit.isFailure(await uncounted.start())).toBe(true);
      expect([uncounted.isAwaited(), [...uncounted.standing]]).toEqual([false, []]);
      const unrecorded = world(kind);
      unrecorded.o.awaitedFails = true;
      expect(Exit.isFailure(await unrecorded.start())).toBe(true);
      expect([unrecorded.counted, unrecorded.back, [...unrecorded.standing]]).toEqual([[], [], []]);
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

    it("a later attempt attaches to an earlier one the runner holds, counting nothing more", async () => {
      const w = world(kind);
      w.runner.answersLost = true;
      expect(notYet(await w.start())).toBe(true);
      w.runner.answersLost = false;
      // Claimed again: attempt 2, the runner holding attempt 1's run.
      expect(Exit.isSuccess(await w.start({ attempt: 2 }))).toBe(true);
      expect([w.counted, w.runner.began, w.back, w.isAwaited(w.of(2).named)]).toEqual([
        [w.key],
        1,
        [],
        false,
      ]);
    });

    it("never attaches to an earlier run the runner gave up telling: concluded, its count kept", async () => {
      const w = world(kind);
      expect(Exit.isSuccess(await w.start())).toBe(true);
      // A day of deliveries never acked: the runner gave up telling attempt 1's run.
      onlyRun(w.runner).state = "Undeliverable";
      expect(Exit.isSuccess(await w.start({ attempt: 2 }))).toBe(true);
      // Attempt 1 concluded, its count standing (it ran); attempt 2 counted, recorded and sent.
      expect([w.concluded, [...w.standing], w.back, w.runner.began]).toEqual([
        [w.rid],
        [w.key, w.of(2).key],
        [],
        2,
      ]);
      expect([w.isAwaited(), w.isAwaited(w.of(2).named)]).toEqual([false, true]);
    });

    it("concludes every earlier run the runner gave up telling, and settles one never reached beside them", async () => {
      // Attempts 1 and 2 given up: both concluded, neither taken back, attempt 3 sent.
      const w = world(kind);
      expect(Exit.isSuccess(await w.start())).toBe(true);
      const first = onlyRun(w.runner);
      first.state = "Undeliverable";
      w.seed(2);
      await givenUp(w.runner, first, w.of(2).named);
      expect(Exit.isSuccess(await w.start({ attempt: 3 }))).toBe(true);
      expect([w.concluded, w.back, w.runner.began]).toEqual([
        [w.rid, reviewIdOf(w.of(2).named)],
        [],
        2,
      ]);
      // Attempt 1 given up, attempt 2 never reached: 1 concluded, 2 taken back, 3 sent.
      const m = world(kind);
      expect(Exit.isSuccess(await m.start())).toBe(true);
      onlyRun(m.runner).state = "Undeliverable";
      m.seed(2);
      expect(Exit.isSuccess(await m.start({ attempt: 3 }))).toBe(true);
      expect([m.concluded, m.back, m.isAwaited(m.of(2).named), m.isAwaited(m.of(3).named)]).toEqual(
        [[m.rid], [`${m.of(2).key} not held`], false, true],
      );
    });

    it("whose own run the runner gave up telling: concluded, and fails for now to run anew", async () => {
      const w = world(kind);
      expect(Exit.isSuccess(await w.start())).toBe(true);
      onlyRun(w.runner).state = "Undeliverable";
      const replayed = await w.start();
      expect(JSON.stringify(replayed)).toContain(RUNNER_GAVE_UP);
      expect([w.concluded, w.counted, w.back, w.runner.began, w.isAwaited()]).toEqual([
        [w.rid],
        [w.key],
        [],
        1,
        false,
      ]);
    });

    it("a later attempt settles an earlier one never reached, then is recorded, counted and sent", async () => {
      const w = world(kind);
      w.runner.startsLost = 1;
      expect(notYet(await w.start())).toBe(true);
      expect(Exit.isSuccess(await w.start({ attempt: 2 }))).toBe(true);
      const two = w.of(2);
      expect(w.back).toEqual([`${w.key} not held`]);
      expect([[...w.standing], w.isAwaited(), w.isAwaited(two.named), w.runner.began]).toEqual([
        [two.key],
        false,
        true,
        1,
      ]);
      expect(w.steps.slice(-3)).toEqual([
        `forgot ${w.rid}`,
        `awaited ${reviewIdOf(two.named)} sent=1`,
        "counted sent=1",
      ]);
    });

    it("a later attempt asks nothing while an earlier one's count cannot go, its record kept", async () => {
      const w = world(kind);
      w.runner.startsLost = 1;
      expect(notYet(await w.start())).toBe(true);
      w.o.takeBackFailsOf = w.key;
      const exit = await w.start({ attempt: 2 });
      expect(JSON.stringify(exit)).toContain(EARLIER_ATTEMPT_KEPT);
      expect([[...w.standing], w.isAwaited(), w.counted]).toEqual([[w.key], true, [w.key]]);
      expect(w.runner.calls.filter((c) => c === `start ${reviewIdOf(w.of(2).named)}`)).toEqual([]);
    });

    it("a later attempt is not yet where the runner cannot say, or still takes, an earlier one", async () => {
      for (const how of ["cannot say", "still taking"] as const) {
        const w = world(kind);
        if (how === "still taking") w.runner.startsIn = "Accepting";
        else w.runner.startsLost = 1;
        expect(notYet(await w.start()), how).toBe(true);
        w.runner.down = how === "cannot say";
        expect(notYet(await w.start({ attempt: 2 })), how).toBe(true);
        expect([w.counted, w.back, w.isAwaited()], how).toEqual([[w.key], [], true]);
      }
    });

    it("cut between an earlier attempt's take-back and its record's end: replayed, it goes once", async () => {
      const w = world(kind);
      w.runner.startsLost = 1;
      expect(notYet(await w.start())).toBe(true);
      w.o.forgetFails = true;
      expect(Exit.isFailure(await w.start({ attempt: 2 }))).toBe(true);
      // Its count back, its record kept: nothing counted or sent for attempt 2.
      expect([[...w.standing], w.isAwaited(), w.counted]).toEqual([[], true, [w.key]]);
      w.o.forgetFails = false;
      expect(Exit.isSuccess(await w.start({ attempt: 2 }))).toBe(true);
      const two = w.of(2);
      expect([[...w.standing], w.isAwaited(), w.runner.began]).toEqual([[two.key], false, 1]);
      // Taken back twice, by its key: harmless, as billing's take-back of a key is once.
      expect(w.back).toEqual([`${w.key} not held`, `${w.key} not held`]);
    });

    it("cut after an earlier attempt went, before the next is counted: replayed, counted once", async () => {
      const w = world(kind);
      w.runner.startsLost = 1;
      expect(notYet(await w.start())).toBe(true);
      w.o.countFails = true;
      expect(Exit.isFailure(await w.start({ attempt: 2 }))).toBe(true);
      expect([[...w.standing], w.isAwaited()]).toEqual([[], false]);
      w.o.countFails = false;
      expect(Exit.isSuccess(await w.start({ attempt: 2 }))).toBe(true);
      expect([[...w.standing], w.back, w.runner.began]).toEqual([
        [w.of(2).key],
        [`${w.key} not held`],
        1,
      ]);
    });

    it("under a claim that is over, asks, counts, records and settles nothing", async () => {
      const w = world(kind);
      w.runner.startsLost = 1;
      expect(notYet(await w.start())).toBe(true);
      w.o.over.add(2);
      expect(JSON.stringify(await w.start({ attempt: 2 }))).toContain("ClaimOver");
      expect([w.counted, w.back, w.isAwaited(), w.runner.began]).toEqual([[w.key], [], true, 0]);
    });

    it("never settles a later attempt's count: only a lower attempt is earlier", async () => {
      const w = world(kind);
      // Attempt 2 counted and recorded, its send never reaching the runner.
      w.runner.startsLost = 1;
      expect(notYet(await w.start({ attempt: 2 }))).toBe(true);
      // Attempt 1, its claim still holding as far as it can tell, starts after it.
      w.runner.startsLost = 1;
      expect(notYet(await w.start({ attempt: 1 }))).toBe(true);
      expect(w.back).toEqual([]);
      expect(w.isAwaited(w.of(2).named)).toBe(true);
    });

    it("settles every earlier attempt never reached, each told whether the repo is private", async () => {
      const w = world(kind);
      w.o.private = true;
      w.runner.startsLost = 2;
      expect(notYet(await w.start({ attempt: 1 }))).toBe(true);
      expect(notYet(await w.start({ attempt: 2 }))).toBe(true);
      expect(Exit.isSuccess(await w.start({ attempt: 3 }))).toBe(true);
      expect(w.back).toEqual([
        `${w.of(1).key} not held private`,
        `${w.of(2).key} not held private`,
      ]);
      expect([[...w.standing], w.runner.began]).toEqual([[w.of(3).key], 1]);
    });

    it("settles each of several earlier attempts recorded and never reached, before it counts", async () => {
      const w = world(kind);
      w.seed(1);
      w.seed(2);
      expect(Exit.isSuccess(await w.start({ attempt: 3 }))).toBe(true);
      expect(w.back).toEqual([`${w.of(1).key} not held`, `${w.of(2).key} not held`]);
      expect([[...w.standing], w.isAwaited(w.of(1).named), w.isAwaited(w.of(2).named)]).toEqual([
        [w.of(3).key],
        false,
        false,
      ]);
    });

    it("settles an earlier attempt before a request the runner never takes is refused", async () => {
      const w = world(kind);
      w.runner.startsLost = 1;
      expect(notYet(await w.start())).toBe(true);
      // Attempt 2's request is none the runner takes (a plan for another provider's model).
      const exit = await w.start({ attempt: 2, onPlan: true });
      expect(JSON.stringify(exit)).toContain("not what the job runner takes");
      expect([w.back, [...w.standing], w.isAwaited()]).toEqual([[`${w.key} not held`], [], false]);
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
        awaiting: () => Effect.succeed([]),
        forgotten: () => Effect.void,
        holds: () => Effect.succeed(true),
        concluded: () => Effect.void,
      }),
    ).toThrow();
  });
});
