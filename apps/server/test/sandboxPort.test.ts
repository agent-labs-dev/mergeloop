// The queue's sandbox over the job runners, as a repository's object builds it where the switch
// lets it (`SandboxPort.ts`): the requester's own adapter, over a real runner in memory behind the
// object binding's shape, GitHub and the stores of the test's own.

import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { RepoName, Review } from "@mergeloop/core";
import type { GitData, GitHub } from "@mergeloop/github";
import {
  FIRST,
  memoryJobLock,
  NO_MERGE_RETRY,
  OFF,
  REQUESTER_TAG,
  ReviewRequests,
  RunnerUnavailable,
  rebaseRequest,
  requesterIdOf,
  restackRef,
  runKeyOf,
  type StackRecord,
  StartUnanswered,
  SWITCHED_OFF,
} from "@mergeloop/requester";
import {
  AttemptClaimOver,
  NOT_YET_FOR_MS,
  RETRY_AFTER_MS,
  RUNNER_BOOT_MS,
  RUNNER_RUN_MS,
  RUNNER_SETTLE_MS,
  RUNNER_STALE_MS,
  type RunAsk,
  reviewAttemptsOf,
  reviewDeliveriesOf,
} from "@mergeloop/review";
import { Job, JobRunner, Runner, Sender } from "@mergeloop/sandbox";
import { harness, PR } from "@mergeloop/sandbox/testing";
import * as Store from "@mergeloop/store";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { begun } from "../../../packages/requester/src/stackMachine.ts";
import {
  delivered,
  failure,
  fixJob,
  output,
  PLACE,
  rebaseJob,
  rebaseOf,
  settings,
  TRUNK_SHA,
} from "../../../packages/requester/test/support.ts";
import {
  frontOver,
  historyOf,
  jobNamed,
  NO_STARTS,
  noReviewWorker,
  noticeOver,
  portOf,
  type RunnerNamespace,
  reviewDeliveriesOver,
  stackRecordsOf,
} from "../src/SandboxPort.ts";

const REPO = Option.getOrThrow(RepoName.parse("o/r"));

/** Real runners in memory, one per key, each behind the object binding's shape. */
const runnersInMemory = (
  o: {
    readonly answersLost?: { n: number };
    /** Starts lost on the way there, the runner never asked, while any are to be lost. */
    readonly startsLost?: { n: number };
    /** While on, no runner can be reached. */
    readonly down?: { on: boolean };
    /** While set, the runner refuses every start for now, saying why. */
    readonly refuses?: { reason: "AtCapacity" | "GitHubUnavailable" | undefined };
  } = {},
) => {
  const made = new Map<string, ReturnType<RunnerNamespace["getByName"]>>();
  const real = new Map<string, Effect.Success<ReturnType<typeof JobRunner.make>>>();
  const keys: Array<string> = [];
  const namespace: RunnerNamespace = {
    getByName: (key) => {
      keys.push(key);
      const had = made.get(key);
      if (had !== undefined) return had;
      const h = harness();
      const runner = Effect.runSync(JobRunner.make(h.storage, h.alarm, h.ports));
      real.set(key, runner);
      const reachable = <A, E>(e: Effect.Effect<A, E>): Effect.Effect<A, E | Error> =>
        Effect.suspend(
          (): Effect.Effect<A, E | Error> =>
            o.down?.on === true ? Effect.fail(new Error("the runner cannot be reached")) : e,
        );
      const shape = {
        // The runner takes the start; its answer is lost on the way back while any are to be lost.
        start: (input: unknown) =>
          reachable(
            Effect.suspend(() => {
              if (o.refuses?.reason !== undefined)
                return Effect.succeed({ _tag: "Refused", reason: o.refuses.reason } as const);
              if (o.startsLost !== undefined && o.startsLost.n > 0) {
                o.startsLost.n -= 1;
                return Effect.fail(new Error("the connection was reset before it was sent"));
              }
              return Effect.flatMap(runner.start(input as never), (reply) => {
                if (o.answersLost === undefined || o.answersLost.n === 0)
                  return Effect.succeed(reply);
                o.answersLost.n -= 1;
                return Effect.fail(new Error("the connection was reset"));
              });
            }),
          ),
        status: () => reachable(runner.status),
        cancel: runner.cancel,
        ack: runner.ack,
        result: runner.result,
      } as unknown as ReturnType<RunnerNamespace["getByName"]>;
      made.set(key, shape);
      return shape;
    },
  };
  return { namespace, keys, made, real };
};

/** GitHub as one PR's job reads it: its head as the job named it, merges allowed. */
const githubOf = (behind: boolean) =>
  ({
    branchSha: (_repo: unknown, branch: string) =>
      Effect.succeed(branch === "main" ? TRUNK_SHA : "a".repeat(40)),
    behind: () => Effect.succeed(behind),
    branchRules: () => Effect.succeed({ mergeMethods: ["squash", "merge", "rebase"] }),
  }) as unknown as GitHub["Service"];

const portWith = (
  o: {
    hasKey?: boolean;
    behind?: boolean;
    runners?: RunnerNamespace;
    answersLost?: { n: number };
    startsLost?: { n: number };
    down?: { on: boolean };
    /** While on, the PR's head is not the one the job named. */
    moved?: { on: boolean };
    /** Whether a job may start: the switch. */
    starts?: boolean;
    /** While set, the runner refuses every start for now. */
    refuses?: { reason: "AtCapacity" | "GitHubUnavailable" | undefined };
    /** The review worker's side; by default, none that runs. */
    reviews?: typeof noReviewWorker;
  } = {},
) => {
  const counted: Array<string> = [];
  /** Whether each count and take-back was told the repository is private. */
  const privately: Array<boolean> = [];
  /** What each job's runner was last asked, as its row records. */
  const marks = new Map<string, string | undefined>();
  const r = runnersInMemory({
    ...(o.answersLost === undefined ? {} : { answersLost: o.answersLost }),
    ...(o.startsLost === undefined ? {} : { startsLost: o.startsLost }),
    ...(o.down === undefined ? {} : { down: o.down }),
    ...(o.refuses === undefined ? {} : { refuses: o.refuses }),
  });
  const github = githubOf(o.behind ?? true);
  const deps: Parameters<typeof portOf>[0] = {
    ...(o.starts === undefined ? {} : { starts: o.starts }),
    place: PLACE,
    repo: REPO,
    runners: o.runners ?? r.namespace,
    github: {
      ...github,
      branchSha: (repo: unknown, branch: string) =>
        o.moved?.on === true && branch !== "main"
          ? Effect.succeed("b".repeat(40))
          : github.branchSha(repo as never, branch),
    } as GitHub["Service"],
    gitData: {} as GitData["Service"],
    repoNodeId: Effect.succeed("R"),
    events: () => Effect.die("not asked here"),
    // The queue's rows as far as a start reads them: what each job's runner was last asked.
    queueStore: {
      runs: Effect.succeed([]),
      // No stack's run begins here: its record is never read.
      stackRecord: () => Effect.die("no stack's record is read here"),
      jobsUnder: () => Effect.succeed([]),
      jobsOfPr: (pr: number) =>
        Effect.sync(() =>
          [...marks]
            .filter(([id]) => id.split("/")[2] === String(pr))
            .map(([id, asked]) => ({
              id,
              trunk: "main",
              pr,
              spec: {},
              startedAt: 0,
              deadline: 0,
              started: false,
              result: Option.none(),
              finishedAt: Option.none(),
              asked: Option.fromNullishOr(asked),
            })),
        ),
    } as never,
    asked: (id, requesterId) =>
      Effect.sync(() => {
        marks.set(id, requesterId);
      }),
    // No stack's run begins here: its record is never written.
    stackWritten: () => Effect.die("no stack's record is written here"),
    reviews: o.reviews ?? noReviewWorker,
    projection: {} as never,
    hasKey: () => Effect.succeed(o.hasKey ?? true),
    onPlan: () => Effect.succeed(false),
    runs: {
      counted: (run, isPrivate) =>
        Effect.sync(() => {
          counted.push(run);
          privately.push(isPrivate);
        }),
      takenBack: (run, isPrivate, why) =>
        Effect.sync(() => {
          counted.push(`back ${run} ${why}`);
          privately.push(isPrivate);
        }),
    },
    finished: () => Effect.die("not asked here"),
    extended: () => Effect.die("not asked here"),
    lock: memoryJobLock(),
  };
  const port = portOf(deps);
  /** The same port over the same runners and rows, the switch as `starts` says: a later alarm's. */
  const switched = (starts: boolean) => portOf({ ...deps, starts });
  /** The counts that stand: each counted, less those taken back. */
  const standing = () => {
    const now = new Set<string>();
    for (const c of counted) {
      const back = /^back (.*) [a-z ]+$/.exec(c);
      if (back === null) now.add(c);
      else for (const k of now) if (c.startsWith(`back ${k} `)) now.delete(k);
    }
    return [...now];
  };
  return { port, switched, counted, privately, standing, marks, keys: r.keys, made: r.made };
};

describe("a review's run, over the object's port", () => {
  it("is asked from the worker's ask as it is, by type: the requester's own, exactly", () => {
    // The same type both ways, every member and whether it is optional: either gaining a member,
    // or narrowing one, fails the typecheck here.
    type Same<A, B> =
      (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
    const same: Same<RunAsk, ReviewRequests.ReviewAsk> = true;
    expect(same).toBe(true);
  });

  const review: ReviewRequests.ReviewAsk = {
    place: PLACE,
    repo: "o/r",
    pr: 1,
    review: 12,
    attempt: 1,
    head: "a".repeat(40),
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
    files: 3,
  };

  /** The review worker's side, recording an attempt as awaited and taking nothing delivered. */
  const recording = {
    awaited: () => Effect.void,
    isAwaited: () => Effect.succeed(false),
    awaiting: () => Effect.succeed([]),
    forgotten: () => Effect.void,
    holds: () => Effect.succeed(true),
    concluded: () => Effect.void,
    store: noReviewWorker.store,
  };
  const answer = (): ReviewRequests.AnswerAsk => ({
    ...review,
    question: "q1",
    finding: Schema.decodeUnknownSync(Review.Finding)({
      id: "f1",
      title: "Retry loop has no cap",
      file: "src/retry.ts",
      line: 42,
      confidence: 90,
      lean: "change",
      finding: "The loop retries forever.",
    }),
    text: "why?",
    sentBack: false,
  });

  it.effect("is not yet where the runner cannot say and the port's record has it awaited", () =>
    Effect.gen(function* () {
      // The record given to the port says this attempt was sent: the runner out of reach, not yet.
      const recorded = portWith({
        down: { on: true },
        reviews: { ...recording, isAwaited: () => Effect.succeed(true) },
      });
      expect(yield* recorded.port.review.startFor(review, false)).toMatchObject({
        kind: "not yet",
      });
      // Never sent: the runner not reached, for now.
      const fresh = portWith({ down: { on: true }, reviews: recording });
      expect(yield* fresh.port.review.startFor(review, false)).toMatchObject({ kind: "for now" });
      expect([recorded.counted, fresh.counted]).toEqual([[], []]);
      // A request the runner never takes: refused for good.
      expect(
        yield* portWith({ reviews: recording }).port.review.startFor(
          { ...review, onPlan: true },
          false,
        ),
      ).toMatchObject({ kind: "refused" });
    }),
  );

  it.effect(
    "says an answer's start as it says a review's: started, not yet, for now, at capacity, refused",
    () =>
      Effect.gen(function* () {
        const t = portWith({ reviews: recording });
        expect(yield* t.port.review.answerFor(answer(), false)).toEqual({ kind: "started" });
        const recorded = portWith({
          down: { on: true },
          reviews: { ...recording, isAwaited: () => Effect.succeed(true) },
        });
        expect(yield* recorded.port.review.answerFor(answer(), false)).toMatchObject({
          kind: "not yet",
        });
        const fresh = portWith({ down: { on: true }, reviews: recording });
        expect(yield* fresh.port.review.answerFor(answer(), false)).toMatchObject({
          kind: "for now",
        });
        const full = portWith({ reviews: recording, refuses: { reason: "AtCapacity" } });
        expect(yield* full.port.review.answerFor(answer(), false)).toMatchObject({
          kind: "at capacity",
        });
        expect(
          yield* portWith({ reviews: recording }).port.review.answerFor(
            { ...answer(), onPlan: true },
            false,
          ),
        ).toMatchObject({ kind: "refused" });
        // A claim that is over: lost.
        const over = portWith({ reviews: { ...recording, holds: () => Effect.succeed(false) } });
        expect(yield* over.port.review.answerFor(answer(), false)).toMatchObject({ kind: "lost" });
      }),
  );

  it.effect("counts a review's run and an answer's as their repository is, private or not", () =>
    Effect.gen(function* () {
      for (const isPrivate of [false, true]) {
        const t = portWith({ reviews: recording });
        expect(yield* t.port.review.startFor(review, isPrivate)).toEqual({ kind: "started" });
        expect(t.privately).toEqual([isPrivate]);
        const a = portWith({ reviews: recording });
        expect(yield* a.port.review.answerFor(answer(), isPrivate)).toEqual({ kind: "started" });
        expect(a.privately).toEqual([isPrivate]);
      }
    }),
  );

  it.effect("says a refusal for want of room apart from any other for now", () =>
    Effect.gen(function* () {
      for (const [reason, kind] of [
        ["AtCapacity", "at capacity"],
        ["GitHubUnavailable", "for now"],
      ] as const) {
        const t = portWith({ reviews: recording, refuses: { reason } });
        expect(yield* t.port.review.startFor(review, false), reason).toMatchObject({ kind });
      }
    }),
  );

  it("waits a not-yet start out by the runner's own bound on a run", () => {
    expect([RUNNER_STALE_MS, RUNNER_BOOT_MS, RUNNER_RUN_MS, RUNNER_SETTLE_MS]).toEqual([
      Runner.STALE_MS,
      Runner.BOOT_MS,
      Runner.RUN_MS,
      Runner.SETTLE_MS,
    ]);
    // The window is that bound and one retry's minute: 49 minutes and one.
    expect(NOT_YET_FOR_MS).toBe(
      Runner.STALE_MS + Runner.BOOT_MS + Runner.RUN_MS + Runner.SETTLE_MS + RETRY_AFTER_MS,
    );
    expect(RETRY_AFTER_MS).toBe(60_000);
  });

  it.effect("says a record or a forget whose claim is over as lost, its own count taken back", () =>
    Effect.gen(function* () {
      const over = () => Effect.fail(new AttemptClaimOver({ reason: "the claim is over" }));
      // The record fails as the claim ends: lost, the count it made taken back, nothing sent.
      const record = portWith({ reviews: { ...recording, awaited: over } });
      expect(yield* record.port.review.startFor(review, false)).toMatchObject({ kind: "lost" });
      expect(record.standing()).toEqual([]);
      // An earlier attempt's forget fails as the claim ends: lost, nothing counted for this one.
      const earlier = { kind: "review", pr: 1, review: 12, attempt: 1 } as const;
      const forget = portWith({
        reviews: {
          ...recording,
          awaiting: () => Effect.succeed([earlier]),
          forgotten: over,
        },
      });
      expect(yield* forget.port.review.startFor({ ...review, attempt: 2 }, false)).toMatchObject({
        kind: "lost",
      });
      expect(forget.counted.filter((c) => !c.startsWith("back"))).toEqual([]);
    }),
  );

  it.effect("acts on nothing under a claim that is over, nor records past its conclusion", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const reviews = { ...reviewAttemptsOf(store), store: noReviewWorker.store };
      const r = yield* store.startReview(
        1 as never,
        "a".repeat(40),
        "main",
        Option.none(),
        Option.none(),
        0,
      );
      const first = Option.getOrThrow(yield* store.claimReview(600_000, 0));
      const t = portWith({ reviews });
      const ask = { ...review, review: r.id, attempt: first.claim };
      expect(yield* t.port.review.startFor(ask, false)).toEqual({ kind: "started" });
      // Its review gone stale: the same start replayed acts on nothing.
      yield* store.staleReview(r.id, first.claim, 1);
      expect(yield* t.port.review.startFor(ask, false)).toMatchObject({ kind: "lost" });
      // Concluded, then started again and claimed anew: the first claim's start, replayed,
      // still acts on nothing.
      yield* store.attemptConcluded({ review: r.id, kind: "review", attempt: first.claim }, 2);
      yield* store.startReview(1 as never, "a".repeat(40), "main", Option.none(), Option.none(), 3);
      const second = Option.getOrThrow(yield* store.claimReview(600_000, 3));
      expect(yield* t.port.review.startFor(ask, false)).toMatchObject({ kind: "lost" });
      expect(t.counted).toEqual([`R r/1/${r.id}/${first.claim}`]);
      // A stale worker's start never settles the newer claim's count.
      const fresh = portWith({ reviews, startsLost: { n: 1 } });
      expect(
        yield* fresh.port.review.startFor({ ...ask, attempt: second.claim }, false),
      ).toMatchObject({ kind: "not yet" });
      expect(yield* fresh.port.review.startFor(ask, false)).toMatchObject({ kind: "lost" });
      expect(fresh.counted).toEqual([`R r/1/${r.id}/${second.claim}`]);
      expect(
        yield* store.isAttemptAwaited({ review: r.id, kind: "review", attempt: second.claim }),
      ).toBe(true);
    }).pipe(Effect.provide(jobStores)),
  );

  it.effect("acts on nothing for a stale worker's answer, the live one's record kept", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const reviews = { ...reviewAttemptsOf(store), store: noReviewWorker.store };
      const r = yield* store.startReview(
        1 as never,
        "a".repeat(40),
        "main",
        Option.none(),
        Option.none(),
        0,
      );
      const held = Option.getOrThrow(yield* store.claimReview(600_000, 0));
      yield* store.finishReview(
        r.id,
        held.claim,
        {
          status: "asks",
          error: Option.none(),
          refused: false,
          ranOut: Option.none(),
          summary: "",
          findings: [],
          asked: ["mona"],
        },
        0,
      );
      const q = yield* store.addQuestion(r.id, "f1", "why?", "mona", 0);
      const [taken] = Option.getOrThrow(yield* store.claimQuestion(600_000, 1));
      const t = portWith({ reviews });
      const answer = (attempt: number): ReviewRequests.AnswerAsk => ({
        ...review,
        review: r.id,
        attempt,
        question: q.id,
        finding: Schema.decodeUnknownSync(Review.Finding)({
          id: "f1",
          title: "Retry loop has no cap",
          file: "src/retry.ts",
          line: 42,
          confidence: 90,
          lean: "change",
          finding: "The loop retries forever.",
        }),
        text: "why?",
        sentBack: false,
      });
      // The live worker's answer, under the claim the question's take gave.
      const live = yield* Effect.exit(t.port.review.starts.answer(answer(taken.claim), false));
      expect(Exit.isSuccess(live)).toBe(true);
      // An older claim's worker: acts on nothing, the live record kept.
      const stale = yield* Effect.exit(t.port.review.starts.answer(answer(taken.claim - 1), false));
      expect(JSON.stringify(stale)).toContain("ClaimOver");
      const at = { review: r.id, kind: "answer", question: q.id, attempt: taken.claim } as const;
      expect(yield* store.isAttemptAwaited(at)).toBe(true);
      expect(t.counted).toEqual([`R a/1/${r.id}/${q.id}/${taken.claim}`]);
    }).pipe(Effect.provide(jobStores)),
  );

  it.effect(
    "records its run in the review's store before it is sent; a later claim attaches to it",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const r = yield* store.startReview(
          1 as never,
          "a".repeat(40),
          "main",
          Option.none(),
          Option.none(),
          0,
        );
        const first = Option.getOrThrow(yield* store.claimReview(600_000, 0));
        const t = portWith({
          reviews: { ...reviewAttemptsOf(store), store: noReviewWorker.store },
        });
        const ask = { ...review, review: r.id, attempt: first.claim };
        expect(yield* t.port.review.startFor(ask, false)).toEqual({ kind: "started" });
        const one = { review: r.id, kind: "review", attempt: first.claim } as const;
        expect(yield* store.isAttemptAwaited(one)).toBe(true);
        // Claimed again past its lease: the runner holds attempt 1's run, which attempt 2 attaches to.
        const second = Option.getOrThrow(yield* store.claimReview(600_000, 600_000));
        expect(yield* t.port.review.startFor({ ...ask, attempt: second.claim }, false)).toEqual({
          kind: "started",
        });
        expect(t.counted).toEqual([`R r/1/${r.id}/${first.claim}`]);
        expect(yield* store.attemptsAwaiting(r.id)).toEqual([{ attempt: one, awaitedAt: 0 }]);
      }).pipe(Effect.provide(jobStores)),
  );

  it.effect("is counted as the queue's runs are, and none is started where the switch is off", () =>
    Effect.gen(function* () {
      const on = portWith({ reviews: recording });
      expect(Exit.isSuccess(yield* Effect.exit(on.port.review.starts.review(review, false)))).toBe(
        true,
      );
      expect(
        Exit.isSuccess(yield* Effect.exit(on.port.review.starts.answer(answer(), false))),
      ).toBe(true);
      expect(on.counted).toEqual(["R r/1/12/1", "R a/1/12/q1/1"]);
      const off = portWith({ starts: false, reviews: recording });
      for (const asked of [
        off.port.review.starts.review(review, false),
        off.port.review.starts.answer(answer(), false),
      ])
        expect(Exit.isFailure(yield* Effect.exit(asked))).toBe(true);
      // Asked whether they hold it, as reads; none started, nothing counted.
      expect(off.counted).toEqual([]);
      for (const runner of off.made.values())
        expect(
          yield* Effect.orDie(runner.status() as Effect.Effect<unknown, unknown>),
        ).toBeUndefined();
    }),
  );
});

describe("the runners' sandbox", () => {
  it.effect("asks the runner for one PR's rebase, counted once, by the queue's front", () =>
    Effect.gen(function* () {
      const t = portWith();
      const job = rebaseJob();
      expect(yield* t.port.sandbox.start(job)).toBeUndefined();
      expect(t.counted).toHaveLength(1);
      // Asked again by the same id, the runner holds it: nothing is asked or counted again.
      expect(yield* t.port.sandbox.start(job)).toBeUndefined();
      expect(t.counted).toHaveLength(1);
      // The runner holding it is the job's own: its key from the queue's tag, the place and the
      // job; no other runner the start looked at holds anything.
      const key = yield* Job.keyOf({
        requesterTag: "queue",
        installationId: PLACE.installationId,
        repoId: PLACE.repoId,
        requesterId: requesterIdOf(job.id, FIRST),
      });
      const holding: Array<string> = [];
      for (const [k, runner] of t.made)
        if ((yield* runner.status() as Effect.Effect<unknown>) !== undefined) holding.push(k);
      expect(holding).toEqual([key]);
    }),
  );

  it.effect(
    "takes a start the runner took but whose answer was lost as not yet, then attaches",
    () =>
      Effect.gen(function* () {
        const t = portWith({ answersLost: { n: 1 } });
        const job = rebaseJob();
        // Not known to have failed: the queue asks the same job again, never another.
        const e = yield* Effect.flip(t.port.sandbox.start(job));
        expect(e._tag).toBe("SandboxNotYet");
        expect(t.counted).toHaveLength(1);
        // Asked again, the runner holds it: the start attaches, nothing counted again.
        expect(yield* t.port.sandbox.start(job)).toBeUndefined();
        expect(t.counted).toHaveLength(1);
        expect(t.counted.filter((c) => c.startsWith("back"))).toEqual([]);
      }),
  );

  it.effect("stays not yet while the runner cannot say whether it holds a start sent", () =>
    Effect.gen(function* () {
      const down = { on: false };
      const t = portWith({ answersLost: { n: 1 }, down });
      const job = rebaseJob();
      expect((yield* Effect.flip(t.port.sandbox.start(job)))._tag).toBe("SandboxNotYet");
      // An outage longer than the queue's poll: each replay is not yet, never an error.
      down.on = true;
      for (let i = 0; i < 3; i++)
        expect((yield* Effect.flip(t.port.sandbox.start(job)))._tag).toBe("SandboxNotYet");
      // The outage over, the replay attaches: one job, one count, nothing taken back.
      down.on = false;
      expect(yield* t.port.sandbox.start(job)).toBeUndefined();
      expect(t.counted).toHaveLength(1);
    }),
  );

  it.effect(
    "takes back the count of a start the runner never had, once a replay asks nothing",
    () =>
      Effect.gen(function* () {
        const moved = { on: false };
        const t = portWith({ startsLost: { n: 1 }, moved });
        const job = rebaseJob();
        // Counted, then lost before the runner had it: not known, so not yet.
        expect((yield* Effect.flip(t.port.sandbox.start(job)))._tag).toBe("SandboxNotYet");
        expect(t.counted).toHaveLength(1);
        const [run] = t.counted;
        // Replayed, the runner holds nothing, and the head has moved: asked nothing, count back.
        moved.on = true;
        expect(yield* t.port.sandbox.start(job)).toMatchObject({
          kind: "event",
          event: { kind: "HeadMoved" },
        });
        expect(t.counted).toContain(`back ${run} not held`);
      }),
  );

  it.effect("keeps the count of a start the runner holds, and of one it is still taking", () =>
    Effect.gen(function* () {
      const t = portWith();
      const job = rebaseJob();
      expect(yield* t.port.sandbox.start(job)).toBeUndefined();
      expect(yield* t.port.sandbox.start(job)).toBeUndefined();
      expect(t.counted.filter((c) => c.startsWith("back"))).toEqual([]);
    }),
  );

  it.effect("answers the jobs it cannot run not ported, asking nothing, counting nothing", () =>
    Effect.gen(function* () {
      const t = portWith();
      const job = rebaseJob();
      const [one] = job.layers;
      if (one === undefined) throw new Error("no layer");
      const fork = { ...one, isCrossRepository: true };
      const two = { ...one, number: 2 as never, headRefName: "other" };
      for (const [what, cannot] of [
        ["a stack with no layer", { ...job, stacked: true, layers: [] }],
        ["a stack with a fork's PR", { ...job, stacked: true, layers: [one, fork] }],
        ["a job on other than one PR", { ...job, layers: [one, two] }],
        ["a job on a PR from a fork", { ...job, layers: [fork] }],
      ] as const) {
        const e = yield* Effect.flip(t.port.sandbox.start(cannot as never));
        expect([e._tag, "where" in e ? e.where : ""], what).toEqual(["NotPorted", what]);
      }
      expect([t.counted, t.keys]).toEqual([[], []]);
    }),
  );

  it.effect("answers a fix with no key for its model as the queue shows one, asking nothing", () =>
    Effect.gen(function* () {
      // On its trunk already: the fix itself is next, which needs the key.
      const t = portWith({ hasKey: false, behind: false });
      const result = yield* t.port.sandbox.start(fixJob());
      expect(result).toMatchObject({ kind: "event", event: { kind: "FixFailed" } });
      // Nothing asked of the runner: no run counted, and none stands.
      expect(t.counted.filter((c) => !c.startsWith("back"))).toEqual([]);
      expect(t.standing()).toEqual([]);
    }),
  );
});

describe("the queue's front over the runners' namespace", () => {
  const stubOf = (fail: unknown) =>
    ({
      getByName: () => ({
        start: () => Effect.fail(fail),
        status: () => Effect.fail(fail),
        cancel: () => Effect.fail(fail),
        ack: () => Effect.fail(fail),
        result: () => Effect.fail(fail),
      }),
    }) as unknown as RunnerNamespace;
  const job = { installationId: 7, repoId: 70, requesterId: "q/1/1/0" };

  it.effect("keeps the runner's own refusals, and takes any other failure as not reached", () =>
    Effect.gen(function* () {
      const invalid = new JobRunner.InvalidRequest({ reason: "bad" });
      const unreadable = new JobRunner.DeliveryUnreadable({ part: "result.json" });
      // A result keeps the runner's word that it cannot read the delivery whole; not a refusal.
      expect(yield* Effect.flip(frontOver(stubOf(unreadable)).result(job, 1))).toBe(unreadable);
      expect(yield* Effect.flip(frontOver(stubOf(invalid)).result(job, 1))).toBeInstanceOf(
        RunnerUnavailable,
      );
      // A start keeps its refusal of the request; any other failure of a start sent is its
      // answer unknown, the runner not reached only where it was never found.
      const request = rebaseRequest(PLACE, rebaseJob(), FIRST, false, TRUNK_SHA, false);
      expect(yield* Effect.flip(frontOver(stubOf(invalid)).start(request))).toBe(invalid);
      expect(yield* Effect.flip(frontOver(stubOf(unreadable)).start(request))).toBeInstanceOf(
        StartUnanswered,
      );
      expect(
        yield* Effect.flip(frontOver(stubOf(new Error("reset"))).start(request)),
      ).toBeInstanceOf(StartUnanswered);
      const lost = yield* Effect.flip(frontOver(stubOf(new Error("reset"))).status(job));
      expect(lost).toBeInstanceOf(RunnerUnavailable);
      const missing = frontOver({
        getByName: () => {
          throw new Error("no binding");
        },
      });
      expect(yield* Effect.flip(missing.status(job))).toBeInstanceOf(RunnerUnavailable);
      expect(yield* Effect.flip(missing.start(request))).toBeInstanceOf(RunnerUnavailable);
      // Where no job starts, a start is not sent: the runner is not asked.
      const sent: Array<string> = [];
      const counting = {
        getByName: () => ({
          ...stubOf(new Error("unused")).getByName(""),
          start: () => Effect.sync(() => void sent.push("start")),
        }),
      } as unknown as RunnerNamespace;
      const refused = yield* Effect.flip(frontOver(counting, false).start(request));
      expect(refused).toEqual(new RunnerUnavailable({ reason: NO_STARTS }));
      expect(sent).toEqual([]);
    }),
  );

  it.effect("says why where a failure's own message is empty, and keeps one it has", () =>
    Effect.gen(function* () {
      const request = rebaseRequest(PLACE, rebaseJob(), FIRST, false, TRUNK_SHA, false);
      const empty = stubOf(new Error(""));
      expect(yield* Effect.flip(frontOver(empty).start(request))).toEqual(
        new StartUnanswered({ reason: "the start's answer never came" }),
      );
      expect(yield* Effect.flip(frontOver(empty).status(job))).toEqual(
        new RunnerUnavailable({ reason: "the job's runner could not be reached" }),
      );
      expect(yield* Effect.flip(frontOver(stubOf(new Error("reset"))).status(job))).toEqual(
        new RunnerUnavailable({ reason: "reset" }),
      );
    }),
  );
});

describe("the PR's history, as the adapter writes it", () => {
  it.effect("hands a job's events to the queue, and writes its spend where billing reads it", () =>
    Effect.gen(function* () {
      const told: Array<string> = [];
      const rows: Array<unknown> = [];
      let refuse = false;
      const projection = {
        apply: (r: ReadonlyArray<unknown>) =>
          Effect.sync(() => {
            rows.push(...r);
            return {
              written: refuse ? 0 : r.length,
              refused: refuse ? [{ index: 0, reason: "unknown repository", retry: true }] : [],
            };
          }),
      } as never;
      const history = historyOf({
        installationId: 7,
        repoId: 70,
        events: (pr, events, key) =>
          Effect.sync(() => void told.push(`${pr} ${key} ${events.map((e) => e.kind).join(",")}`)),
        projection,
      });
      yield* history.record(
        3,
        [
          { kind: "a", message: "one" },
          { kind: "b", message: "two" },
        ],
        "k",
      );
      // Handed to the queue's door as they are: it keeps them once for their key.
      expect(told).toEqual(["3 k a,b"]);
      const spent = {
        jobKey: "job k",
        attempt: 2,
        pr: 3,
        task: "fix" as const,
        effort: "high",
        metered: { requests: 0 } as never,
        events: [],
      };
      yield* history.spent(spent);
      expect(rows[0]).toMatchObject({
        _tag: "Run",
        installationId: 7,
        repoId: 70,
        jobKey: "job k",
        attempt: 2,
        pr: 3,
        task: "fix",
      });
      refuse = true;
      yield* Effect.flip(history.spent(spent));
    }),
  );
});

describe("a queue job by what its request names", () => {
  const stores = Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
    Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
  );
  const named = (pr: number, run: number, job: number) =>
    ({ pr, run, job, variant: FIRST }) as const;
  const found = (o: Option.Option<{ readonly id: string; readonly open: boolean }>) =>
    Option.map(o, (j) => [j.id, j.open]);

  it.effect("is the job of its PR, run and job, the latest where keys share them", () =>
    Effect.gen(function* () {
      const store = yield* Store.QueueStore;
      const add = (id: string, trunk: string, pr: number, startedAt: number) =>
        store.addJob({ id, trunk, pr, spec: { id }, startedAt, deadline: startedAt + 100 });
      yield* store.saveRun("main", { kind: "job" });
      yield* add("R/main/1/1/0", "main", 1, 10);
      yield* add("R/main/1/1/1", "main", 1, 11);
      yield* add("R/main/1/3/0", "main", 1, 12);
      yield* add("R/main/2/1/0", "main", 2, 13);
      yield* store.finishJob("R/main/1/3/0", { kind: "error" }, 14);
      // The same PR, run and job under another trunk, recorded later: it is the one named.
      yield* store.saveRun("next", { kind: "job" });
      yield* add("R/next/1/1/0", "next", 1, 20);
      expect(found(yield* jobNamed(store)(named(1, 1, 0)))).toEqual(
        Option.some(["R/next/1/1/0", true]),
      );
      // The run's second job, not its first.
      expect(found(yield* jobNamed(store)(named(1, 1, 1)))).toEqual(
        Option.some(["R/main/1/1/1", true]),
      );
      // Its deadline, as its row has it: what a delivery's merge is bounded by.
      expect(Option.map(yield* jobNamed(store)(named(2, 1, 0)), (j) => j.deadline)).toEqual(
        Option.some(13 + 100),
      );
      // One that reported is no longer open.
      expect(found(yield* jobNamed(store)(named(1, 3, 0)))).toEqual(
        Option.some(["R/main/1/3/0", false]),
      );
      expect(found(yield* jobNamed(store)(named(2, 1, 0)))).toEqual(
        Option.some(["R/main/2/1/0", true]),
      );
      expect(Option.isNone(yield* jobNamed(store)(named(3, 1, 0)))).toBe(true);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is found while its row is kept, its lane's run gone, and beside the lane", () =>
    Effect.gen(function* () {
      const store = yield* Store.QueueStore;
      yield* store.saveRun("main", { kind: "job" });
      yield* store.addJob({
        id: "R/main/1/1/0",
        trunk: "main",
        pr: 1,
        spec: {},
        startedAt: 1,
        deadline: 9,
      });
      yield* store.finishJob("R/main/1/1/0", { kind: "error" }, 5);
      yield* store.deleteRun("main");
      expect(found(yield* jobNamed(store)(named(1, 1, 0)))).toEqual(
        Option.some(["R/main/1/1/0", false]),
      );
      // A job getting a PR ready, under the key beside the lane, has no lane run at all.
      yield* store.addJob({
        id: `R/${Store.PREP_JOBS}/4/2/0`,
        trunk: Store.PREP_JOBS,
        pr: 4,
        spec: {},
        startedAt: 6,
        deadline: 9,
      });
      expect(found(yield* jobNamed(store)(named(4, 2, 0)))).toEqual(
        Option.some([`R/${Store.PREP_JOBS}/4/2/0`, true]),
      );
    }).pipe(Effect.provide(stores)),
  );
});

const jobStores = Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

describe("a stack's records, in the object's store", () => {
  it.effect("are read back as written, each over the version read, unsettled until settled", () =>
    Effect.gen(function* () {
      const store = yield* Store.QueueStore;
      const repo = yield* Store.RepoStore;
      // Written as the queue's door writes it: in a transaction of the object's store.
      const records = stackRecordsOf(store, (id, version, next) =>
        repo.transaction(store.writeStackRecord(id, version, next)),
      );
      const first = begun([1, 2], ["h1", "h2"], TRUNK_SHA, true);
      expect(yield* records.read("j")).toBeUndefined();
      expect(yield* records.write("j", 0, first)).toBe(true);
      expect(yield* records.read("j")).toEqual(first);
      expect(yield* records.owing).toEqual(["j"]);
      // Replayed over the version it read, the write is not made again.
      expect(yield* records.write("j", 0, first)).toBe(false);
      const done = { ...first, version: 2, phase: "done" as const };
      expect(yield* records.write("j", 1, done)).toBe(true);
      expect(yield* records.read("j")).toEqual(done);
      expect(yield* records.owing).toEqual([]);
    }).pipe(Effect.provide(jobStores)),
  );
});

describe("a runner's notice, read over the port", () => {
  const job = rebaseJob();
  const d = delivered(rebaseOf(job), output());
  const text = Sender.encode({ who: d.who, attempt: d.attempt });

  /**
   * A port over the runners, that of the delivery's job telling `told` of every attempt and holding
   * that attempt; the queue holding `job` as `open`.
   */
  const over = (
    told: unknown,
    open: boolean | undefined,
    ownKey = "",
    reviews: typeof noReviewWorker = noReviewWorker,
  ) => {
    const asked: Array<string> = [];
    const finished: Array<string> = [];
    /** The runners reached, by key: the requester's tag first in each. */
    const keys: Array<string> = [];
    let isOpen = open;
    const runners = {
      getByName: (key: string) => {
        keys.push(key);
        return {
          result: (attempt: number) =>
            Effect.suspend(() => {
              asked.push(`result ${attempt}`);
              return told instanceof Error ? Effect.fail(told) : Effect.succeed(told);
            }),
          ack: (attempt: number) => Effect.sync(() => void asked.push(`ack ${attempt}`)),
          status: () =>
            Effect.succeed(
              key === ownKey
                ? { attempt: d.attempt, digest: d.digest, state: "Notifying" }
                : undefined,
            ),
          start: () => Effect.die("not asked here"),
          cancel: () => Effect.void,
        };
      },
    } as unknown as RunnerNamespace;
    const row = () => ({
      id: job.id,
      trunk: "main",
      pr: 1,
      spec: job,
      startedAt: 0,
      deadline: 0,
      started: true,
      result: isOpen ? Option.none() : Option.some({}),
      finishedAt: Option.none(),
      asked: Option.none(),
    });
    const port = portOf({
      place: PLACE,
      repo: REPO,
      runners,
      github: githubOf(false),
      gitData: {} as GitData["Service"],
      // What the queue's job ids begin with, as `rebaseJob`'s do.
      repoNodeId: Effect.succeed("R"),
      events: () => Effect.void,
      queueStore: {
        jobsOfPr: () => Effect.sync(() => (isOpen === undefined ? [] : [row()])),
      } as never,
      projection: { apply: () => Effect.succeed({ written: 1, refused: [] }) } as never,
      hasKey: () => Effect.succeed(true),
      onPlan: () => Effect.succeed(false),
      runs: { counted: () => Effect.void, takenBack: () => Effect.void },
      finished: (id, result) =>
        Effect.sync(() => {
          finished.push(`${id} ${result.kind}`);
          isOpen = false;
        }),
      extended: () => Effect.void,
      asked: () => Effect.void,
      stackWritten: () => Effect.die("no stack's record is written here"),
      reviews,
      lock: memoryJobLock(),
    });
    return { notice: noticeOver(port), asked, finished, keys };
  };

  it.effect(
    "hands a delivered review to the review worker's store, acked; unacked where none takes it",
    () =>
      Effect.gen(function* () {
        const built = ReviewRequests.reviewRequest({
          place: PLACE,
          repo: "o/r",
          pr: 1,
          review: 12,
          attempt: 1,
          head: "a".repeat(40),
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
          files: 3,
        });
        if (built._tag !== "Request") throw new Error(built.why);
        const told = delivered(built.request, output(), null, "review");
        const notice = Sender.encode({ who: told.who, attempt: told.attempt });
        const taken: Array<string> = [];
        const store: typeof noReviewWorker = {
          awaited: () => Effect.void,
          isAwaited: () => Effect.succeed(true),
          awaiting: () => Effect.succeed([]),
          forgotten: () => Effect.void,
          holds: () => Effect.succeed(true),
          concluded: () => Effect.void,
          store: {
            reviewed: (n) =>
              Effect.as(
                Effect.sync(() => void taken.push(n.kind)),
                "concluded",
              ),
            answered: (n) =>
              Effect.as(
                Effect.sync(() => void taken.push(n.kind)),
                "concluded",
              ),
          },
        };
        const given = over({ _tag: "Delivered", delivered: told }, true, "", store);
        expect(yield* given.notice(notice)).toBe("acked");
        expect([taken, given.asked]).toEqual([["review"], ["result 1", "ack 1"]]);
        // The worker that does not run yet takes none: the take fails, nothing acked.
        const none = over({ _tag: "Delivered", delivered: told }, true, "");
        expect(Exit.isFailure(yield* Effect.exit(none.notice(notice)))).toBe(true);
        expect(none.asked).toEqual(["result 1"]);
        // A run the provider would not run, where the port is given no privacy for reviews: its
        // take-back cannot be judged, so the take fails, nothing acked; given it, acked.
        const notRun = {
          _tag: "Delivered",
          delivered: {
            ...delivered(
              built.request,
              failure("NotStarted"),
              { outcome: { type: "unavailable", reason: "refused" }, events: [] },
              "review",
            ),
          },
        };
        const blind = over(notRun, true, "", store);
        expect(Exit.isFailure(yield* Effect.exit(blind.notice(notice)))).toBe(true);
        expect(blind.asked).toEqual(["result 1"]);
        const known = over(notRun, true, "", { ...store, isPrivate: Effect.succeed(false) });
        expect(yield* known.notice(notice)).toBe("acked");
        expect(known.asked).toEqual(["result 1", "ack 1"]);
      }),
  );

  it.effect(
    "takes a review's delivery by its attempt's record over the real store, concluded before the ack",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const head = "a".repeat(40);
        const reviews = {
          ...reviewAttemptsOf(store),
          store: reviewDeliveriesOver(reviewDeliveriesOf(store, () => Effect.void)),
        };
        /** A review of `pr`, claimed and its attempt recorded; its delivery, ending as `ending`. */
        const sent = (pr: number, ending: Parameters<typeof delivered>[1], recorded = true) =>
          Effect.gen(function* () {
            const r = yield* store.startReview(
              pr as never,
              head,
              "main",
              Option.none(),
              Option.none(),
              0,
            );
            const c = Option.getOrThrow(yield* store.claimReview(600_000, 0));
            const built = ReviewRequests.reviewRequest({
              place: PLACE,
              repo: "o/r",
              pr,
              review: r.id,
              attempt: c.claim,
              head,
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
              files: 3,
            });
            if (built._tag !== "Request") throw new Error(built.why);
            const at = { review: r.id, kind: "review", attempt: c.claim } as const;
            if (recorded) yield* store.attemptAwaited(at, 0);
            const told = delivered(built.request, ending, null, "review");
            return {
              id: r.id,
              told,
              notice: Sender.encode({ who: told.who, attempt: told.attempt }),
            };
          });
        const rows = (id: number) =>
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            sql.unsafe<{
              concluded_at: number | null;
              delivery: string | null;
              conclusion_due: number;
            }>(
              "SELECT concluded_at, delivery, conclusion_due FROM review_attempts WHERE review = ?",
              [id],
            ),
          );
        // A head that moved: the review dropped, its attempt concluded, then acked.
        const moved = yield* sent(1, failure("HeadMoved"));
        const t = over({ _tag: "Delivered", delivered: moved.told }, true, "", reviews);
        expect(yield* t.notice(moved.notice)).toBe("acked");
        expect(t.asked).toEqual(["result 1", "ack 1"]);
        expect(Option.getOrThrow(yield* store.review(moved.id)).status).toBe("stale");
        const [row] = yield* rows(moved.id);
        expect([row?.concluded_at !== null, row?.conclusion_due]).toEqual([true, 0]);
        // The trunk the run was asked against kept beside its end, for the conclusion to check.
        expect(JSON.parse(row?.delivery ?? "null")).toEqual({
          ended: { kind: "outdated" },
          trunk: "main",
          metered: null,
          events: [],
        });
        // Told again, as a cut before the ack replays it: acked, nothing more written.
        expect(yield* t.notice(moved.notice)).toBe("acked");
        expect(yield* rows(moved.id)).toEqual([row]);
        // Its findings: the end handed to the conclusion, the review left running for it.
        const found = yield* sent(2, output());
        // Its spend and events kept with it, as the runner told them.
        const metered = { calls: 3, cost: "0.42" };
        const events = [{ kind: "reviewed", message: "two findings" }];
        const withFindings = {
          ...found.told,
          review: { summary: "s", findings: [] },
          ran: { outcome: { type: "done" as const }, events },
          metered: metered as never,
        };
        const f = over({ _tag: "Delivered", delivered: withFindings }, true, "", reviews);
        expect(yield* f.notice(found.notice)).toBe("acked");
        expect(Option.getOrThrow(yield* store.review(found.id)).status).toBe("running");
        const kept = JSON.parse(Option.getOrThrow(yield* store.deliveryDue(found.id)).delivery);
        expect(kept).toMatchObject({ ended: { kind: "reviewed" }, metered, events });
        // An answer's delivery is taken by its attempt's record: none awaited by that name, it is
        // acked and dropped, nothing written of the review's own attempt.
        const asked = yield* sent(4, output());
        const answerId = `a/4/${asked.id}/q1/1`;
        const answer = {
          ...asked.told,
          who: { ...asked.told.who, requesterId: answerId },
          request: { ...asked.told.request, task: "answer", requesterId: answerId } as never,
        };
        const a = over({ _tag: "Delivered", delivered: answer }, true, "", reviews);
        const notice = Sender.encode({ who: answer.who, attempt: 1 });
        expect(yield* a.notice(notice)).toBe("acked");
        expect(a.asked).toEqual(["result 1", "ack 1"]);
        expect((yield* rows(asked.id)).map((r) => r.concluded_at)).toEqual([null]);
        // No such attempt recorded: acked and dropped in one log line, nothing written.
        const none = yield* sent(3, failure("HeadMoved"), false);
        const logs: Array<string> = [];
        const n = over({ _tag: "Delivered", delivered: none.told }, true, "", reviews);
        expect(
          yield* n
            .notice(none.notice)
            .pipe(
              Effect.provide(
                Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
              ),
            ),
        ).toBe("acked");
        expect(logs.filter((l) => l.includes("dropped"))).toHaveLength(1);
        expect(Option.getOrThrow(yield* store.review(none.id)).status).toBe("running");
        expect(yield* rows(none.id)).toEqual([]);
      }).pipe(Effect.provide(jobStores)),
  );

  it.effect(
    "hands a review's notice to the review's consumer alone, and a job's to the job's",
    () =>
      Effect.gen(function* () {
        const taken: Array<string> = [];
        const spy: typeof noReviewWorker = {
          awaited: () => Effect.void,
          isAwaited: () => Effect.succeed(false),
          awaiting: () => Effect.succeed([]),
          forgotten: () => Effect.void,
          holds: () => Effect.succeed(true),
          concluded: () => Effect.void,
          store: {
            reviewed: (n) =>
              Effect.as(
                Effect.sync(() => void taken.push(n.kind)),
                "concluded",
              ),
            answered: (n) =>
              Effect.as(
                Effect.sync(() => void taken.push(n.kind)),
                "concluded",
              ),
          },
        };
        // A review's: read through the review's front, not yet told; the job's take never asked.
        const review = over({ _tag: "None" }, true, "", spy);
        const who = { ...d.who, requesterTag: "review", requesterId: "r/1/12/1" };
        expect(yield* review.notice(Sender.encode({ who, attempt: 1 }))).toBe("left");
        expect(review.keys).toEqual([yield* Job.keyOf(who)]);
        expect([review.finished, taken]).toEqual([[], []]);
        // A job's: taken by the job's consumer, through the queue's front; the review's never asked.
        const job = over({ _tag: "Delivered", delivered: d }, true, yield* Job.keyOf(d.who), spy);
        expect(yield* job.notice(text)).toBe("acked");
        const own = yield* Job.keyOf(d.who);
        expect(job.keys.length > 0 && job.keys.every((k) => k !== review.keys[0])).toBe(true);
        expect(job.keys).toContain(own);
        expect(taken).toEqual([]);
      }),
  );

  it.effect(
    "takes an open job's result into the queue once, and acks it each time it is told",
    () =>
      Effect.gen(function* () {
        const t = over({ _tag: "Delivered", delivered: d }, true, yield* Job.keyOf(d.who));
        expect(yield* t.notice(text)).toBe("acked");
        // Told again before the runner's ack landed: the queue takes nothing twice.
        expect(yield* t.notice(text)).toBe("acked");
        expect(t.finished).toEqual([`${job.id} event`]);
        expect(t.asked).toEqual(["result 1", "ack 1", "result 1", "ack 1"]);
      }),
  );

  it.effect("for a job the queue no longer knows changes nothing, and is acked", () =>
    Effect.gen(function* () {
      const t = over({ _tag: "Delivered", delivered: d }, undefined);
      expect(yield* t.notice(text)).toBe("acked");
      expect(t.finished).toEqual([]);
      expect(t.asked).toEqual(["result 1", "ack 1"]);
    }),
  );

  it.effect("not told yet is left, gone is gone, another requester's is dropped, unasked", () =>
    Effect.gen(function* () {
      expect(yield* over({ _tag: "None" }, true).notice(text)).toBe("left");
      expect(yield* over({ _tag: "Gone" }, true).notice(text)).toBe("gone");
      const other = over({ _tag: "Delivered", delivered: d }, true);
      const theirs = Sender.encode({ who: { ...d.who, requesterTag: "review" }, attempt: 1 });
      expect(yield* other.notice(theirs)).toBe("dropped");
      expect(yield* other.notice("not a notice")).toBe("dropped");
      // The queue's own tag, but another repository's job: never one this port asked for.
      const elsewhere = Sender.encode({ who: { ...d.who, repoId: d.who.repoId + 1 }, attempt: 1 });
      expect(yield* other.notice(elsewhere)).toBe("dropped");
      expect(other.asked).toEqual([]);
    }),
  );

  it.effect("fails where the runner cannot be reached: nothing taken, for the queue to retry", () =>
    Effect.gen(function* () {
      const t = over(new Error("reset"), true);
      expect(yield* Effect.flip(t.notice(text))).toBeInstanceOf(RunnerUnavailable);
      expect(t.finished).toEqual([]);
    }),
  );

  /**
   * A port over runners in memory and the queue's own store, its job recorded and started there:
   * what it took, and whether it may start jobs (`starts`, the switch).
   */
  const realOver = (starts: boolean) =>
    Effect.gen(function* () {
      const store = yield* Store.QueueStore;
      const r = runnersInMemory();
      const finished: Array<string> = [];
      const counted: Array<string> = [];
      const deps = (may: boolean) =>
        portOf({
          place: PLACE,
          repo: REPO,
          runners: r.namespace,
          github: githubOf(true),
          gitData: {} as GitData["Service"],
          repoNodeId: Effect.succeed("R"),
          events: () => Effect.void,
          queueStore: store,
          projection: { apply: () => Effect.succeed({ written: 1, refused: [] }) } as never,
          hasKey: () => Effect.succeed(true),
          onPlan: () => Effect.succeed(false),
          runs: {
            counted: (run) => Effect.sync(() => void counted.push(run)),
            takenBack: (run, _p, why) => Effect.sync(() => void counted.push(`back ${run} ${why}`)),
          },
          finished: (id, result) =>
            Effect.andThen(
              Effect.sync(() => void finished.push(`${id} ${result.kind}`)),
              Effect.asVoid(store.finishJob(id, result, 1)),
            ),
          extended: () => Effect.void,
          asked: (id, requesterId) => Effect.asVoid(store.markAsked(id, requesterId)),
          stackWritten: () => Effect.die("no stack's record is written here"),
          reviews: noReviewWorker,
          lock: memoryJobLock(),
          starts: may,
        });
      yield* store.saveRun("main", { kind: "job" });
      yield* store.addJob({
        id: job.id,
        trunk: "main",
        pr: 1,
        spec: job,
        startedAt: 0,
        deadline: 9,
      });
      // Started while the switch was on, by the port that may.
      expect(yield* deps(true).sandbox.start(job)).toBeUndefined();
      const key = yield* Job.keyOf(d.who);
      const runner = r.real.get(key);
      if (runner === undefined) throw new Error("the job's runner was not asked");
      return { port: deps(starts), runner, finished, counted, r };
    });

  it.effect("takes a job's end over a real runner: into the queue once, acked to it", () =>
    Effect.gen(function* () {
      const t = yield* realOver(true);
      const held = yield* t.runner.status;
      if (held === undefined) throw new Error("the runner holds no job");
      // Cancelled, the runner ends the job and tells its end.
      yield* t.runner.cancel(held.digest);
      yield* t.runner.settled;
      expect(yield* noticeOver(t.port)(text)).toBe("acked");
      expect(t.finished).toEqual([`${job.id} error`]);
      expect((yield* t.runner.status)?.state).toBe("Delivered");
      // Told again: nothing taken twice.
      expect(yield* noticeOver(t.port)(text)).toBe("acked");
      expect(t.finished).toHaveLength(1);
    }).pipe(Effect.provide(jobStores)),
  );

  it.effect("the switch off, still takes the end of a job the queue started", () =>
    Effect.gen(function* () {
      const t = yield* realOver(false);
      const held = yield* t.runner.status;
      if (held === undefined) throw new Error("the runner holds no job");
      yield* t.runner.cancel(held.digest);
      yield* t.runner.settled;
      expect(yield* noticeOver(t.port)(text)).toBe("acked");
      expect(t.finished).toEqual([`${job.id} error`]);
      expect((yield* t.runner.status)?.state).toBe("Delivered");
    }).pipe(Effect.provide(jobStores)),
  );

  it.effect(
    "the switch off, starts nothing new: no runner asked, nothing counted, the PR told",
    () =>
      Effect.gen(function* () {
        const t = yield* realOver(false);
        const before = [...t.r.keys];
        const counts = t.counted.filter((c) => !c.startsWith("back")).length;
        const other = { ...rebaseJob(), id: "R/main/2/1/0", number: 2 } as typeof job;
        const e = yield* Effect.flip(t.port.sandbox.start(other));
        // Not retried as a failure for now: the PR leaves once, told why.
        expect([e._tag, "feature" in e ? e.feature : ""]).toEqual(["NotPorted", OFF]);
        expect(t.counted.filter((c) => !c.startsWith("back"))).toHaveLength(counts);
        // Looked at, maybe (whether it holds the job), but never asked to start it.
        for (const k of t.r.keys.slice(before.length))
          expect(yield* t.r.real.get(k)?.status ?? Effect.succeed(undefined)).toBeUndefined();
      }).pipe(Effect.provide(jobStores)),
  );
});

describe("a rebase's end whose next step is a merge of the trunk in", () => {
  // A rebase that may merge ran out of time: its next step is the same rebase, as a merge.
  const job = rebaseJob();
  const timedOutAs = (variant: typeof FIRST) =>
    delivered(
      rebaseOf(job, variant, true),
      failure("DeadlineExceeded", "the rebase ran out of time"),
    );
  const timedOut = timedOutAs(FIRST);

  const over = (starts: boolean, variant: typeof FIRST = FIRST) =>
    Effect.gen(function* () {
      const timedOut = timedOutAs(variant);
      const text = Sender.encode({ who: timedOut.who, attempt: timedOut.attempt });
      const ownKey = yield* Job.keyOf(timedOut.who);
      const told: Array<string> = [];
      const finished: Array<unknown> = [];
      const runners = {
        getByName: (key: string) => ({
          result: () => Effect.succeed({ _tag: "Delivered", delivered: timedOut }),
          ack: (attempt: number) => Effect.sync(() => void told.push(`ack ${attempt}`)),
          status: () =>
            Effect.succeed(
              key === ownKey
                ? { attempt: timedOut.attempt, digest: timedOut.digest, state: "Notifying" }
                : undefined,
            ),
          start: () =>
            Effect.sync(() => {
              told.push("start");
              return { _tag: "Accepted", acceptedAt: 0 };
            }),
          cancel: () => Effect.void,
        }),
      } as unknown as RunnerNamespace;
      const port = portOf({
        place: PLACE,
        repo: REPO,
        runners,
        github: githubOf(false),
        gitData: {} as GitData["Service"],
        repoNodeId: Effect.succeed("R"),
        events: (_pr, events) => Effect.sync(() => void told.push(...events.map((e) => e.kind))),
        queueStore: {
          jobsOfPr: () =>
            Effect.succeed([
              {
                id: job.id,
                trunk: "main",
                pr: 1,
                spec: job,
                startedAt: 0,
                // Still to come: its merge may yet be asked.
                deadline: 3_600_000,
                started: true,
                result: Option.none(),
                finishedAt: Option.none(),
                asked: Option.none(),
              },
            ]),
        } as never,
        projection: {} as never,
        hasKey: () => Effect.succeed(true),
        onPlan: () => Effect.succeed(false),
        runs: { counted: () => Effect.void, takenBack: () => Effect.void },
        finished: (_id, result) => Effect.sync(() => void finished.push(result)),
        extended: () => Effect.void,
        asked: () => Effect.void,
        stackWritten: () => Effect.die("no stack's record is written here"),
        reviews: noReviewWorker,
        lock: memoryJobLock(),
        starts,
      });
      return { taken: yield* noticeOver(port)(text), told, finished };
    });

  it.effect("the switch off: ends the job as a rebase not finished, starts nothing, acks", () =>
    Effect.gen(function* () {
      const t = yield* over(false);
      expect(t.taken).toBe("acked");
      expect(t.finished).toEqual([
        {
          kind: "event",
          event: {
            kind: "RebaseFailed",
            reason: `the rebase ran out of time: ${NO_MERGE_RETRY}`,
            heads: [timedOut.request.expectedHead],
          },
        },
      ]);
      // No merge asked, and none told on the PR's history.
      expect(t.told).not.toContain("start");
      expect(t.told).not.toContain("merging-base");
      expect(t.told).toContain("ack 1");
    }),
  );

  it.effect("the switch off, before a fix: ends the job as a restack not finished", () =>
    Effect.gen(function* () {
      const t = yield* over(false, { beforeFix: true, merge: false });
      expect(t.taken).toBe("acked");
      expect(t.finished).toMatchObject([
        { kind: "event", event: { kind: "RestackFailed", heads: [timedOut.request.expectedHead] } },
      ]);
      expect(JSON.stringify(t.finished)).toContain("before the fix");
    }),
  );

  it.effect("the switch on: tells the merge on the PR's history and asks it", () =>
    Effect.gen(function* () {
      const t = yield* over(true);
      expect(t.told).toContain("merging-base");
      expect(t.told).toContain("start");
      expect(t.finished).toEqual([]);
    }),
  );
});

describe("a stack's run, over the object's port", () => {
  const ID = "R/main/10/1/0";
  const layer = (n: number) => ({
    number: n as never,
    headRefName: `pr-${n}`,
    headRefOid: "a".repeat(40),
    isCrossRepository: false,
  });
  /** Stack 10 of `layers`, on `main`, each behind it: its run asks its bottom layer first. */
  const stackJob = (layers: ReadonlyArray<number> = [1, 2]) =>
    ({
      ...rebaseJob(),
      id: ID,
      number: 10 as never,
      stacked: true,
      layers: layers.map(layer),
    }) as ReturnType<typeof rebaseJob>;
  /** The requester's name for layer `pr`'s job of the stack's run. */
  const whoOf = (pr: number) => ({
    requesterTag: REQUESTER_TAG,
    installationId: PLACE.installationId,
    repoId: PLACE.repoId,
    requesterId: requesterIdOf(ID, FIRST, pr),
  });

  /**
   * A port over runners in memory and the object's own store, the stack's job recorded there, its
   * records written as the queue's door writes them: what it counted and what the queue was told.
   */
  const stackOver = (
    job: ReturnType<typeof rebaseJob>,
    o: Parameters<typeof runnersInMemory>[0] = {},
  ) =>
    Effect.gen(function* () {
      const store = yield* Store.QueueStore;
      const repo = yield* Store.RepoStore;
      const r = runnersInMemory(o);
      const finished: Array<string> = [];
      const counted: Array<string> = [];
      const port = portOf({
        place: PLACE,
        repo: REPO,
        runners: r.namespace,
        github: githubOf(true),
        gitData: {} as GitData["Service"],
        repoNodeId: Effect.succeed("R"),
        events: () => Effect.void,
        queueStore: store,
        projection: { apply: () => Effect.succeed({ written: 1, refused: [] }) } as never,
        hasKey: () => Effect.succeed(true),
        onPlan: () => Effect.succeed(false),
        runs: {
          counted: (run) => Effect.sync(() => void counted.push(run)),
          takenBack: (run, _p, why) => Effect.sync(() => void counted.push(`back ${run} ${why}`)),
        },
        finished: (id, result) =>
          Effect.andThen(
            Effect.sync(() => void finished.push(`${id} ${result.kind}`)),
            Effect.asVoid(store.finishJob(id, result, 1)),
          ),
        extended: () => Effect.void,
        asked: (id, requesterId) => Effect.asVoid(store.markAsked(id, requesterId)),
        stackWritten: (id, version, next) =>
          repo.transaction(store.writeStackRecord(id, version, next)),
        reviews: noReviewWorker,
        lock: memoryJobLock(),
      });
      yield* store.addJob({
        id: job.id,
        trunk: "main",
        pr: 10,
        spec: job,
        startedAt: 0,
        deadline: 9,
      });
      /** The runner of layer `pr`'s job, if it was asked. */
      const runnerOf = (pr: number) => Effect.map(Job.keyOf(whoOf(pr)), (key) => r.real.get(key));
      /** The stack's record as the store keeps it. */
      const record = Effect.map(
        store.stackRecord(ID),
        (x) => Option.getOrUndefined(x) as StackRecord | undefined,
      );
      return { port, store, r, finished, counted, runnerOf, record };
    });

  it.effect(
    "begins: its record in the object's store, its bottom layer asked by its own name, counted once",
    () =>
      Effect.gen(function* () {
        const t = yield* stackOver(stackJob());
        expect(yield* t.port.sandbox.start(stackJob())).toBeUndefined();
        const r = yield* t.record;
        expect([r?.phase, r?.inFlight?.layer, r?.layers]).toEqual(["running", 1, [1, 2]]);
        expect(yield* t.store.unsettledStacks).toEqual([ID]);
        // Layer 1's job, held by its runner; layer 2's not asked yet.
        expect((yield* (yield* t.runnerOf(1))?.status ?? Effect.succeed(undefined))?.attempt).toBe(
          1,
        );
        expect(yield* t.runnerOf(2)).toBeUndefined();
        expect(t.counted).toEqual([runKeyOf(ID, requesterIdOf(ID, FIRST, 1))]);
        // Nothing of a lone PR's: no ask recorded on the job's row, nothing told the queue.
        const [row] = yield* t.store.jobsOfPr(10);
        expect([Option.getOrUndefined(row?.asked ?? Option.none()), t.finished]).toEqual([
          undefined,
          [],
        ]);
      }).pipe(Effect.provide(jobStores)),
  );

  it.effect(
    "started again, attaches to the run it holds: nothing asked again, nothing counted",
    () =>
      Effect.gen(function* () {
        const t = yield* stackOver(stackJob());
        expect(yield* t.port.sandbox.start(stackJob())).toBeUndefined();
        const before = yield* t.record;
        expect(yield* t.port.sandbox.start(stackJob())).toBeUndefined();
        expect(yield* t.record).toEqual(before);
        expect((yield* (yield* t.runnerOf(1))?.status ?? Effect.succeed(undefined))?.attempt).toBe(
          1,
        );
        expect(t.counted).toHaveLength(1);
      }).pipe(Effect.provide(jobStores)),
  );

  it.effect("its start's answer lost: not yet, its count kept; asked again, attached to it", () =>
    Effect.gen(function* () {
      const t = yield* stackOver(stackJob(), { answersLost: { n: 1 } });
      expect((yield* Effect.flip(t.port.sandbox.start(stackJob())))._tag).toBe("SandboxNotYet");
      // Asked, its answer lost: the record still asks it, and the count stands.
      expect((yield* t.record)?.inFlight?.layer).toBe(1);
      expect(t.counted.filter((c) => c.startsWith("back"))).toEqual([]);
      expect(yield* t.port.sandbox.start(stackJob())).toBeUndefined();
      expect((yield* (yield* t.runnerOf(1))?.status ?? Effect.succeed(undefined))?.attempt).toBe(1);
      expect(new Set(t.counted)).toEqual(new Set([runKeyOf(ID, requesterIdOf(ID, FIRST, 1))]));
    }).pipe(Effect.provide(jobStores)),
  );

  it.effect(
    "refused for now by the runner: fails for the queue to retry, its count taken back",
    () =>
      Effect.gen(function* () {
        const refuses = { reason: "AtCapacity" as "AtCapacity" | undefined };
        const t = yield* stackOver(stackJob(), { refuses });
        const e = yield* Effect.flip(t.port.sandbox.start(stackJob()));
        expect([e._tag, "reason" in e ? e.reason : ""]).toEqual([
          "SandboxError",
          "the sandbox is at capacity",
        ]);
        const run = runKeyOf(ID, requesterIdOf(ID, FIRST, 1));
        expect(t.counted).toEqual([run, `back ${run} refused`]);
        // Still owed its ask: the queue's next start asks it, and the runner holds it.
        expect(yield* t.store.unsettledStacks).toEqual([ID]);
        refuses.reason = undefined;
        expect(yield* t.port.sandbox.start(stackJob())).toBeUndefined();
        expect((yield* (yield* t.runnerOf(1))?.status ?? Effect.succeed(undefined))?.attempt).toBe(
          1,
        );
      }).pipe(Effect.provide(jobStores)),
  );

  it.effect(
    "its layer's end comes back through the notice: the queue told once, the run settled",
    () =>
      Effect.gen(function* () {
        const job = stackJob([1]);
        const t = yield* stackOver(job);
        expect(yield* t.port.sandbox.start(job)).toBeUndefined();
        const runner = yield* t.runnerOf(1);
        const held = yield* runner?.status ?? Effect.succeed(undefined);
        if (runner === undefined || held === undefined)
          throw new Error("the layer's runner holds no job");
        // Cancelled, the runner ends the layer's job and tells its end.
        yield* runner.cancel(held.digest);
        yield* runner.settled;
        const text = Sender.encode({ who: whoOf(1), attempt: held.attempt });
        expect(yield* noticeOver(t.port)(text)).toBe("acked");
        expect(t.finished).toEqual([`${ID} error`]);
        const [row] = yield* t.store.jobsOfPr(10);
        expect(Option.isSome(row?.result ?? Option.none())).toBe(true);
        expect([(yield* t.record)?.phase, yield* t.store.unsettledStacks]).toEqual(["done", []]);
        // Told again: nothing taken twice.
        expect(yield* noticeOver(t.port)(text)).toBe("acked");
        expect(t.finished).toHaveLength(1);
      }).pipe(Effect.provide(jobStores)),
  );

  it.effect(
    "stopped by the queue: its layer asked to stop, the run settled once the runner says so",
    () =>
      Effect.gen(function* () {
        const t = yield* stackOver(stackJob());
        expect(yield* t.port.sandbox.start(stackJob())).toBeUndefined();
        const runner = yield* t.runnerOf(1);
        if (runner === undefined) throw new Error("the layer's runner holds no job");
        yield* t.port.sandbox.stop?.(ID) ?? Effect.void;
        yield* runner.settled;
        const now = yield* runner.status;
        expect(
          now === undefined || ["Notifying", "Delivered", "Undeliverable"].includes(now.state),
        ).toBe(true);
        expect(yield* t.port.sandbox.stop?.(ID) ?? Effect.succeed(false)).toBe(true);
        expect(yield* t.store.unsettledStacks).toEqual([]);
        expect(t.finished).toEqual([]);
      }).pipe(Effect.provide(jobStores)),
  );
});

describe("a stack's run over the object's port, its layers to their end", () => {
  const ID = "R/main/10/1/0";
  const [H1, H2] = ["1".repeat(40), "2".repeat(40)];
  const [C1, C2] = ["c1".repeat(20), "c2".repeat(20)];
  const job = {
    ...rebaseJob(),
    id: ID,
    number: 10 as never,
    stacked: true,
    layers: [1, 2].map((n) => ({
      number: n as never,
      headRefName: `pr-${n}`,
      headRefOid: n === 1 ? H1 : H2,
      isCrossRepository: false,
    })),
  } as ReturnType<typeof rebaseJob>;
  const whoOf = (pr: number) => ({
    requesterTag: REQUESTER_TAG,
    installationId: PLACE.installationId,
    repoId: PLACE.repoId,
    requesterId: requesterIdOf(ID, FIRST, pr),
  });
  const runKey = (pr: number) => runKeyOf(ID, requesterIdOf(ID, FIRST, pr));

  /**
   * The stack's job in the object's store, and a port over it as the object builds one: runners in
   * memory that read the PR at the head asked, GitHub's branches and refs in memory, the job's
   * deadline and result in the store. `log` has each call on GitHub's refs and to the queue, in
   * order; `refused`, a runner refusing the next start for good.
   */
  const world = () =>
    Effect.gen(function* () {
      const store = yield* Store.QueueStore;
      const repo = yield* Store.RepoStore;
      const refs = new Map<string, string>([
        ["refs/heads/main", TRUNK_SHA],
        ["refs/heads/pr-1", H1],
        ["refs/heads/pr-2", H2],
      ]);
      const log: Array<string> = [];
      const counted: Array<string> = [];
      const refused = { next: false };
      const real = new Map<string, Effect.Success<ReturnType<typeof JobRunner.make>>>();
      const made = new Map<string, ReturnType<RunnerNamespace["getByName"]>>();
      const runners: RunnerNamespace = {
        getByName: (key) => {
          const had = made.get(key);
          if (had !== undefined) return had;
          const h = harness();
          type ReadPr = typeof h.ports.github.readPr;
          // The PR read at the head asked: the runner runs the job.
          const readPr: ReadPr = (req) =>
            Effect.succeed({
              _tag: "Did",
              value: {
                ...PR,
                number: req.prNumber,
                baseRepoId: PLACE.repoId,
                headRepoId: PLACE.repoId,
                headSha: req.expectedHead,
                headRef: `pr-${req.prNumber}`,
              },
            } as never);
          const ports = { ...h.ports, github: { ...h.ports.github, readPr } };
          const runner = Effect.runSync(JobRunner.make(h.storage, h.alarm, ports));
          real.set(key, runner);
          const shape = {
            start: (input: unknown) =>
              Effect.suspend(() => {
                if (!refused.next) return runner.start(input as never);
                refused.next = false;
                return Effect.fail(new JobRunner.InvalidRequest({ reason: "a field it refuses" }));
              }),
            status: () => runner.status,
            cancel: runner.cancel,
            ack: runner.ack,
            result: runner.result,
          } as unknown as ReturnType<RunnerNamespace["getByName"]>;
          made.set(key, shape);
          return shape;
        },
      };
      const github = {
        branchSha: (_: unknown, branch: string) =>
          Effect.sync(() => refs.get(`refs/heads/${branch}`) ?? ""),
        behind: () => Effect.succeed(true),
        branchRules: () => Effect.succeed({ mergeMethods: ["squash", "merge", "rebase"] }),
        commit: (_: unknown, sha: string) => Effect.succeed({ sha, parents: ["p"] }),
      } as unknown as GitHub["Service"];
      const gitData = {
        createRef: (_: unknown, name: string, sha: string) =>
          Effect.sync(() => {
            log.push(`createRef ${name} ${sha}`);
            refs.set(name, sha);
          }),
        deleteRef: (_: unknown, name: string) =>
          Effect.sync(() => {
            log.push(`deleteRef ${name}`);
            refs.delete(name);
          }),
        updateBranches: (_: string, moves: ReadonlyArray<{ branch: string; after: string }>) =>
          Effect.sync(() => {
            log.push(`updateBranches ${moves.map((m) => `${m.branch}=${m.after}`).join(" ")}`);
            for (const m of moves) refs.set(`refs/heads/${m.branch}`, m.after);
          }),
      } as unknown as GitData["Service"];
      const portOver = (starts = true) =>
        portOf({
          starts,
          place: PLACE,
          repo: REPO,
          runners,
          github,
          gitData,
          repoNodeId: Effect.succeed("R"),
          events: () => Effect.void,
          queueStore: store,
          projection: { apply: () => Effect.succeed({ written: 1, refused: [] }) } as never,
          hasKey: () => Effect.succeed(true),
          onPlan: () => Effect.succeed(false),
          runs: {
            counted: (run) => Effect.sync(() => void counted.push(run)),
            takenBack: (run, _p, why) => Effect.sync(() => void counted.push(`back ${run} ${why}`)),
          },
          finished: (id, result) =>
            Effect.andThen(
              Effect.sync(() => void log.push(`finished ${id} ${JSON.stringify(result)}`)),
              Effect.asVoid(store.finishJob(id, result, 1)),
            ),
          extended: (id, until) => Effect.asVoid(store.extendJob(id, until)),
          asked: (id, requesterId) => Effect.asVoid(store.markAsked(id, requesterId)),
          stackWritten: (id, version, next) =>
            repo.transaction(store.writeStackRecord(id, version, next)),
          reviews: noReviewWorker,
          lock: memoryJobLock(),
        });
      yield* store.addJob({ id: ID, trunk: "main", pr: 10, spec: job, startedAt: 0, deadline: 9 });
      const runnerOf = (pr: number) =>
        Effect.gen(function* () {
          const runner = real.get(yield* Job.keyOf(whoOf(pr)));
          if (runner === undefined) throw new Error(`layer ${pr}'s job was never asked`);
          return runner;
        });
      /** Layer `pr`'s job ends as its runner tells it, `ending`: its notice, for a port to read. */
      const ends = (
        pr: number,
        ending:
          | { readonly _tag: "Clean"; readonly created: string }
          | { readonly _tag: "Rejected"; readonly reason: string },
      ) =>
        Effect.gen(function* () {
          const runner = yield* runnerOf(pr);
          const held = yield* runner.status;
          if (held === undefined) throw new Error(`layer ${pr}'s runner holds no job`);
          yield* runner.settled;
          yield* runner.publisherFetched(held.attempt, 1);
          yield* runner.settled;
          yield* runner.prepared(held.attempt, 1, ending);
          yield* runner.settled;
          return Sender.encode({ who: whoOf(pr), attempt: held.attempt });
        });
      const deadline = Effect.map(store.jobsOfPr(10), ([row]) => row?.deadline ?? 0);
      const record = Effect.map(
        store.stackRecord(ID),
        (r) => Option.getOrUndefined(r) as StackRecord | undefined,
      );
      return { store, refs, log, counted, refused, portOver, runnerOf, ends, deadline, record };
    });

  it.effect(
    "runs to its end: each layer asked and counted once, the branches moved together, the queue told once",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        const port = w.portOver();
        expect(yield* port.sandbox.start(job)).toBeUndefined();
        // Asked layer 1: the job's deadline moved on for it.
        const first = yield* w.deadline;
        expect(first).toBeGreaterThan(9);
        expect(w.counted).toEqual([runKey(1)]);
        // Layer 1 ends clean: its ref made on its commit, and layer 2 asked onto it.
        const one = yield* w.ends(1, { _tag: "Clean", created: C1 });
        expect(yield* noticeOver(port)(one)).toBe("acked");
        expect(w.log).toEqual([`createRef ${restackRef(ID, 1)} ${C1}`]);
        expect((yield* w.record)?.inFlight?.layer).toBe(2);
        expect(w.counted).toEqual([runKey(1), runKey(2)]);
        expect(yield* w.deadline).toBeGreaterThanOrEqual(first);
        // Layer 2 ends clean: both branches in one update, the ref gone, the queue told once.
        const two = yield* w.ends(2, { _tag: "Clean", created: C2 });
        expect(yield* noticeOver(port)(two)).toBe("acked");
        // Told of every layer's head it moved, bottom to top.
        const rebased = {
          kind: "event",
          event: { kind: "Rebased", head: C2, base: TRUNK_SHA, heads: [C1, C2] },
        };
        expect(w.log).toEqual([
          `createRef ${restackRef(ID, 1)} ${C1}`,
          `createRef ${restackRef(ID, 2)} ${C2}`,
          `updateBranches pr-1=${C1} pr-2=${C2}`,
          `finished ${ID} ${JSON.stringify(rebased)}`,
          `deleteRef ${restackRef(ID, 1)}`,
          `deleteRef ${restackRef(ID, 2)}`,
        ]);
        expect([(yield* w.record)?.phase, yield* w.store.unsettledStacks]).toEqual(["done", []]);
        // The same notice again: nothing done twice.
        expect(yield* noticeOver(port)(two)).toBe("acked");
        expect(w.log).toHaveLength(6);
        expect(w.counted).toEqual([runKey(1), runKey(2)]);
      }).pipe(Effect.provide(jobStores)),
  );

  it.effect(
    "goes on over a fresh port on the same store, as after a restart: nothing asked again",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        const before = w.portOver();
        expect(yield* before.sandbox.start(job)).toBeUndefined();
        const one = yield* w.ends(1, { _tag: "Clean", created: C1 });
        expect(yield* noticeOver(before)(one)).toBe("acked");
        // The object restarted: its lock and port anew, its store the same.
        const after = w.portOver();
        expect(yield* after.sandbox.start(job)).toBeUndefined();
        expect(w.counted).toEqual([runKey(1), runKey(2)]);
        const two = yield* w.ends(2, { _tag: "Clean", created: C2 });
        expect(yield* noticeOver(after)(two)).toBe("acked");
        expect(w.log.filter((l) => l.startsWith("finished"))).toHaveLength(1);
        expect(w.refs.get("refs/heads/pr-2")).toBe(C2);
      }).pipe(Effect.provide(jobStores)),
  );

  it.effect(
    "refused for good at its start: the queue told once of an error, its count taken back",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        w.refused.next = true;
        const port = w.portOver();
        expect(yield* port.sandbox.start(job)).toBeUndefined();
        expect(w.log.map((l) => l.split(" ").slice(0, 2).join(" "))).toEqual([`finished ${ID}`]);
        expect(w.log[0]).toContain('"kind":"error"');
        expect(w.counted).toEqual([runKey(1), `back ${runKey(1)} refused`]);
        expect([(yield* w.record)?.phase, yield* w.store.unsettledStacks]).toEqual(["done", []]);
        // Asked again by the queue: the run is over, nothing asked.
        expect(yield* port.sandbox.start(job)).toBeUndefined();
        expect(w.counted).toHaveLength(2);
        expect(w.log).toHaveLength(1);
      }).pipe(Effect.provide(jobStores)),
  );

  it.effect(
    "a layer failing: no branch moved, the ref below deleted, the queue told which layer",
    () =>
      Effect.gen(function* () {
        const w = yield* world();
        const port = w.portOver();
        expect(yield* port.sandbox.start(job)).toBeUndefined();
        expect(yield* noticeOver(port)(yield* w.ends(1, { _tag: "Clean", created: C1 }))).toBe(
          "acked",
        );
        const two = yield* w.ends(2, { _tag: "Rejected", reason: "the conflict is left" });
        expect(yield* noticeOver(port)(two)).toBe("acked");
        expect(w.log.slice(0, 2)).toEqual([
          `createRef ${restackRef(ID, 1)} ${C1}`,
          `deleteRef ${restackRef(ID, 1)}`,
        ]);
        expect(w.log.filter((l) => l.startsWith("updateBranches"))).toEqual([]);
        const [told] = w.log.filter((l) => l.startsWith("finished"));
        expect(told).toContain('"kind":"RebaseFailed"');
        expect(told).toContain("#2: the conflict is left");
        expect([w.refs.get("refs/heads/pr-1"), w.refs.get("refs/heads/pr-2")]).toEqual([H1, H2]);
        expect(yield* w.store.unsettledStacks).toEqual([]);
      }).pipe(Effect.provide(jobStores)),
  );

  it.effect("stopped: not taken until the runner says its layer stopped", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const port = w.portOver();
      expect(yield* port.sandbox.start(job)).toBeUndefined();
      const stop = port.sandbox.stop;
      if (stop === undefined) throw new Error("the port's sandbox takes no stop");
      // Asked while layer 1 runs: the stop is sent, not yet taken.
      expect(yield* stop(ID)).toBe(false);
      const runner = yield* w.runnerOf(1);
      yield* runner.settled;
      expect(yield* stop(ID)).toBe(true);
      expect([(yield* w.record)?.phase, yield* w.store.unsettledStacks]).toEqual(["cancelled", []]);
      expect(w.log.filter((l) => l.startsWith("finished"))).toEqual([]);
    }).pipe(Effect.provide(jobStores)),
  );

  it.effect("cancelled: its stack's run cancelled, its layer asked to stop", () =>
    Effect.gen(function* () {
      const w = yield* world();
      const port = w.portOver();
      expect(yield* port.sandbox.start(job)).toBeUndefined();
      yield* port.sandbox.cancel(ID);
      const runner = yield* w.runnerOf(1);
      yield* runner.settled;
      expect((yield* w.record)?.phase).toBe("cancelled");
      const now = yield* runner.status;
      expect(
        now === undefined || ["Notifying", "Delivered", "Undeliverable"].includes(now.state),
      ).toBe(true);
    }).pipe(Effect.provide(jobStores)),
  );

  describe("the switch turned off while it runs", () => {
    const off = (e: unknown) => [
      (e as { _tag?: string })._tag,
      (e as { feature?: string }).feature,
    ];

    it.effect("begins none: no record, nothing asked, nothing counted, the PR told why", () =>
      Effect.gen(function* () {
        const w = yield* world();
        expect(off(yield* Effect.flip(w.portOver(false).sandbox.start(job)))).toEqual([
          "NotPorted",
          OFF,
        ]);
        expect([yield* w.record, w.counted, w.log]).toEqual([undefined, [], []]);
      }).pipe(Effect.provide(jobStores)),
    );

    it.effect(
      "ends a run between its layers: the next not asked, its ref gone, the queue told once",
      () =>
        Effect.gen(function* () {
          const w = yield* world();
          expect(yield* w.portOver().sandbox.start(job)).toBeUndefined();
          // Switched off as layer 1 runs: its end is taken by the next alarm's port.
          const port = w.portOver(false);
          const one = yield* w.ends(1, { _tag: "Clean", created: C1 });
          expect(yield* noticeOver(port)(one)).toBe("acked");
          expect(w.counted).toEqual([runKey(1)]);
          const told = w.log.filter((l) => l.startsWith("finished"));
          expect(told).toHaveLength(1);
          expect(told[0]).toContain(SWITCHED_OFF);
          expect(w.log.filter((l) => l.startsWith("updateBranches"))).toEqual([]);
          expect([(yield* w.record)?.phase, yield* w.store.unsettledStacks]).toEqual(["done", []]);
          expect(w.refs.has(restackRef(ID, 1))).toBe(false);
          // Its start asked again, the switch on or off: nothing asked, nothing counted again.
          for (const starts of [false, true])
            yield* Effect.exit(w.portOver(starts).sandbox.start(job));
          expect(w.counted).toEqual([runKey(1)]);
        }).pipe(Effect.provide(jobStores)),
    );

    it.effect("stops a layer as it runs, on the queue's cancel", () =>
      Effect.gen(function* () {
        const w = yield* world();
        expect(yield* w.portOver().sandbox.start(job)).toBeUndefined();
        yield* w.portOver(false).sandbox.cancel(ID);
        const runner = yield* w.runnerOf(1);
        yield* runner.settled;
        const now = yield* runner.status;
        expect(
          now === undefined || ["Notifying", "Delivered", "Undeliverable"].includes(now.state),
        ).toBe(true);
        expect((yield* w.record)?.phase).toBe("cancelled");
      }).pipe(Effect.provide(jobStores)),
    );

    it.effect("stops a layer as it runs, on a push's stop, and takes it", () =>
      Effect.gen(function* () {
        const w = yield* world();
        expect(yield* w.portOver().sandbox.start(job)).toBeUndefined();
        const port = w.portOver(false);
        if (port.sandbox.stop === undefined || port.sandbox.stoppable === undefined)
          throw new Error("the port's sandbox takes no stop");
        expect(yield* port.sandbox.stoppable(ID)).toBe(true);
        expect(yield* port.sandbox.stop(ID)).toBe(false);
        yield* (yield* w.runnerOf(1)).settled;
        expect(yield* port.sandbox.stop(ID)).toBe(true);
      }).pipe(Effect.provide(jobStores)),
    );
  });
});

describe("a late notice of a layer of a stack's run that settled", () => {
  const ID = "R/main/10/1/0";
  const stack = {
    ...rebaseJob(),
    id: ID,
    number: 10 as never,
    stacked: true,
    layers: [1, 2].map((n) => ({
      number: n as never,
      headRefName: `pr-${n}`,
      headRefOid: "a".repeat(40),
      isCrossRepository: false,
    })),
  } as ReturnType<typeof rebaseJob>;
  // Layer 1's attempt, as its runner delivers it.
  const told = delivered(
    { ...rebaseOf(rebaseJob()), requesterId: requesterIdOf(ID, FIRST, 1) },
    output(),
  );
  const text = Sender.encode({ who: told.who, attempt: told.attempt });
  /** The run as it settled: told, every ref gone. */
  const done = {
    ...begun([1, 2], ["a".repeat(40), "a".repeat(40)], TRUNK_SHA, true),
    phase: "done",
  };

  /** A port over the object's store, whose runner tells layer 1's attempt: what it acked, and told. */
  const over = Effect.gen(function* () {
    const store = yield* Store.QueueStore;
    const repo = yield* Store.RepoStore;
    const asked: Array<string> = [];
    const finished: Array<string> = [];
    const runners = {
      getByName: () => ({
        result: (attempt: number) =>
          Effect.sync(() => {
            asked.push(`result ${attempt}`);
            return { _tag: "Delivered", delivered: told };
          }),
        ack: (attempt: number) => Effect.sync(() => void asked.push(`ack ${attempt}`)),
        status: () =>
          Effect.succeed({ attempt: told.attempt, digest: told.digest, state: "Notifying" }),
        start: () => Effect.die("not asked here"),
        cancel: () => Effect.void,
      }),
    } as unknown as RunnerNamespace;
    const port = portOf({
      place: PLACE,
      repo: REPO,
      runners,
      github: githubOf(false),
      gitData: {} as GitData["Service"],
      repoNodeId: Effect.succeed("R"),
      events: () => Effect.void,
      queueStore: store,
      projection: { apply: () => Effect.succeed({ written: 1, refused: [] }) } as never,
      hasKey: () => Effect.succeed(true),
      onPlan: () => Effect.succeed(false),
      runs: { counted: () => Effect.void, takenBack: () => Effect.void },
      finished: (id) => Effect.sync(() => void finished.push(id)),
      extended: () => Effect.void,
      asked: () => Effect.void,
      stackWritten: (id, version, next) =>
        repo.transaction(store.writeStackRecord(id, version, next)),
      reviews: noReviewWorker,
      lock: memoryJobLock(),
    });
    yield* store.addJob({ id: ID, trunk: "main", pr: 10, spec: stack, startedAt: 0, deadline: 9 });
    yield* store.writeStackRecord(ID, 0, { version: 1, settled: true, record: done });
    return { store, notice: noticeOver(port), asked, finished };
  });

  it.effect("its job pruned, its record gone with it: acked, nothing taken", () =>
    Effect.gen(function* () {
      const t = yield* over;
      yield* t.store.finishJob(ID, { kind: "event", event: { kind: "HeadMoved" } }, 1);
      expect(yield* t.store.pruneJobs(2)).toBe(1);
      expect(yield* t.store.stackRecord(ID)).toEqual(Option.none());
      expect(yield* t.notice(text)).toBe("acked");
      expect([t.asked, t.finished]).toEqual([["result 1", "ack 1"], []]);
    }).pipe(Effect.provide(jobStores)),
  );

  it.effect("its job ended, not yet pruned: its record kept, acked, nothing taken", () =>
    Effect.gen(function* () {
      const t = yield* over;
      yield* t.store.finishJob(ID, { kind: "event", event: { kind: "HeadMoved" } }, 1);
      expect(yield* t.store.pruneJobs(1)).toBe(0);
      expect(yield* t.notice(text)).toBe("acked");
      expect([t.asked, t.finished]).toEqual([["result 1", "ack 1"], []]);
      expect(Option.isSome(yield* t.store.stackRecord(ID))).toBe(true);
    }).pipe(Effect.provide(jobStores)),
  );

  it.effect("its job still open: its record kept, acked, nothing taken", () =>
    Effect.gen(function* () {
      const t = yield* over;
      expect(yield* t.store.pruneJobs(Number.MAX_SAFE_INTEGER)).toBe(0);
      expect(yield* t.notice(text)).toBe("acked");
      expect([t.asked, t.finished]).toEqual([["result 1", "ack 1"], []]);
      expect(Option.isSome(yield* t.store.stackRecord(ID))).toBe(true);
    }).pipe(Effect.provide(jobStores)),
  );
});

describe("one PR's job, the switch turned off while it runs", () => {
  const off = (e: unknown) => [(e as { _tag?: string })._tag, (e as { feature?: string }).feature];

  it.effect("starts none not begun: nothing asked, nothing counted, the PR told why", () =>
    Effect.gen(function* () {
      const t = portWith();
      expect(off(yield* Effect.flip(t.switched(false).sandbox.start(rebaseJob())))).toEqual([
        "NotPorted",
        OFF,
      ]);
      expect(t.counted).toEqual([]);
      // Looked at (whether one holds the job), but none asked to start it.
      for (const runner of t.made.values())
        expect(
          yield* Effect.orDie(runner.status() as Effect.Effect<unknown, unknown>),
        ).toBeUndefined();
    }),
  );

  it.effect("goes on with a job the runner holds: nothing asked or counted again", () =>
    Effect.gen(function* () {
      const t = portWith();
      const job = rebaseJob();
      expect(yield* t.port.sandbox.start(job)).toBeUndefined();
      expect(yield* t.switched(false).sandbox.start(job)).toBeUndefined();
      expect(t.counted).toHaveLength(1);
    }),
  );

  it.effect(
    "takes back the count of a job asked that the runner never held, then starts it once, switched on",
    () =>
      Effect.gen(function* () {
        const t = portWith({ startsLost: { n: 1 } });
        const job = rebaseJob();
        expect((yield* Effect.flip(t.port.sandbox.start(job)))._tag).toBe("SandboxNotYet");
        expect(t.standing()).toHaveLength(1);
        expect(off(yield* Effect.flip(t.switched(false).sandbox.start(job)))).toEqual([
          "NotPorted",
          OFF,
        ]);
        expect([t.standing(), t.marks.get(job.id)]).toEqual([[], undefined]);
        // Switched on again, its start asked again: started once, counted once.
        expect(yield* t.switched(true).sandbox.start(job)).toBeUndefined();
        expect(t.standing()).toHaveLength(1);
      }),
  );

  it.effect("stops a job as it runs, on the queue's cancel", () =>
    Effect.gen(function* () {
      const t = portWith();
      const job = rebaseJob();
      expect(yield* t.port.sandbox.start(job)).toBeUndefined();
      yield* t.switched(false).sandbox.cancel(job.id);
      const states: Array<string> = [];
      for (const runner of t.made.values()) {
        const now = (yield* Effect.orDie(runner.status() as Effect.Effect<unknown, unknown>)) as
          | { readonly state: string }
          | undefined;
        if (now !== undefined) states.push(now.state);
      }
      expect(states.every((st) => !st.startsWith("Running"))).toBe(true);
      expect(states.length).toBeGreaterThan(0);
    }),
  );
});
