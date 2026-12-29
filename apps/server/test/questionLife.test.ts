// A question's take over the runners' real port: a start the runner never answers ends a day past
// the question's asking, nothing started after; and a retake applies every check, the key and the
// day's count included, whatever run of it is under way.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, Review, ReviewSettings } from "@mergeloop/core";
import type { GitData, GitHub } from "@mergeloop/github";
import { defaultSettings } from "@mergeloop/queue";
import { memoryJobLock } from "@mergeloop/requester";
import {
  EXPIRED,
  LEASE_MS,
  NO_KEY,
  NOT_YET_FOR_MS,
  QUESTION_LIFE_MS,
  QUESTION_LIMITS,
  questionTake,
  RETRY_AFTER_MS,
  reviewAttemptsOf,
} from "@mergeloop/review";
import { JobRunner } from "@mergeloop/sandbox";
import { harness } from "@mergeloop/sandbox/testing";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { PLACE, TRUNK_SHA } from "../../../packages/requester/test/support.ts";
import { noReviewWorker, portOf, type RunnerNamespace } from "../src/SandboxPort.ts";

const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const PR = 7 as PrNumber;
const HEAD = "a".repeat(40);
const T0 = 1_700_000_000_000;

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));

const seedAsked = Effect.gen(function* () {
  const store = yield* Store.ReviewStore;
  yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
  const r = Option.getOrThrow(yield* store.claimReview(0, T0));
  const finding = Schema.decodeUnknownSync(Review.Judged)({
    id: "f1",
    kind: "other",
    title: "Null dereference",
    confidence: 90,
    lean: "change",
    finding: "Null dereference on empty queue",
    sent_back: true,
    asked: false,
    threaded: true,
    bar: 50,
  });
  yield* store.concludeReview(
    r.id,
    { kind: "claim", claim: r.claim },
    {
      kind: "done",
      done: {
        status: "changes",
        error: Option.none(),
        refused: false,
        ranOut: Option.none(),
        summary: "One finding",
        findings: [finding],
        asked: [],
      },
      settles: [],
    },
    T0,
  );
  yield* store.askQuestion(r.id, "f1", "@mergeloop why?", "maint", T0, QUESTION_LIMITS);
  return r.id;
});

const makePort = (
  store: Store.ReviewStore["Service"],
  opts: { startsLost?: { n: number }; forceStatus?: { state: string } } = {},
) => {
  const counted: Array<string> = [];
  const takenBack: Array<string> = [];
  let runnerStarts = 0;
  const made = new Map<string, ReturnType<RunnerNamespace["getByName"]>>();
  const runners: RunnerNamespace = {
    getByName: (key) => {
      const had = made.get(key);
      if (had !== undefined) return had;
      const h = harness();
      const runner = Effect.runSync(JobRunner.make(h.storage, h.alarm, h.ports));
      const shape = {
        start: (input: unknown) =>
          Effect.suspend(() => {
            if (opts.startsLost !== undefined && opts.startsLost.n > 0) {
              opts.startsLost.n -= 1;
              return Effect.fail(new Error("connection reset before runner persisted"));
            }
            runnerStarts += 1;
            return runner.start(input as never);
          }),
        status: () =>
          opts.forceStatus !== undefined ? Effect.succeed(opts.forceStatus) : runner.status,
        cancel: runner.cancel,
        ack: runner.ack,
        result: runner.result,
      } as unknown as ReturnType<RunnerNamespace["getByName"]>;
      made.set(key, shape);
      return shape;
    },
  };
  const port = portOf({
    place: PLACE,
    repo: REPO,
    runners,
    github: {} as GitHub["Service"],
    gitData: {} as GitData["Service"],
    repoNodeId: Effect.succeed("R"),
    events: () => Effect.void,
    queueStore: {
      runs: Effect.succeed([]),
      stackRecord: () => Effect.succeed(Option.none()),
      jobsUnder: () => Effect.succeed([]),
      jobsOfPr: () => Effect.succeed([]),
      unsettledStacks: Effect.succeed([]),
    } as never,
    projection: { apply: () => Effect.succeed({ refused: [] }) } as never,
    hasKey: () => Effect.succeed(false),
    onPlan: () => Effect.succeed(false),
    runs: {
      counted: (run) =>
        Effect.sync(() => {
          counted.push(run);
        }),
      takenBack: (run) =>
        Effect.sync(() => {
          takenBack.push(run);
        }),
    },
    finished: () => Effect.void,
    asked: () => Effect.void,
    stackWritten: () => Effect.succeed(true),
    extended: () => Effect.void,
    reviews: { ...reviewAttemptsOf(store), store: noReviewWorker.store },
    lock: memoryJobLock(),
  });
  return { port, counted, takenBack, getRunnerStarts: () => runnerStarts };
};

const takeWith = (
  store: Store.ReviewStore["Service"],
  start: ReturnType<typeof makePort>["port"]["review"]["answerFor"],
  hasKey: boolean,
) =>
  questionTake({
    place: PLACE,
    repo: REPO.toString(),
    store,
    pull: () =>
      Effect.succeed({
        head: HEAD,
        fork: false,
        base: "main",
        trunk: "main",
        private: false,
        changedFiles: 1,
      }),
    told: () =>
      Effect.succeed({
        requested: true as const,
        settings: defaultSettings(),
        bars: ReviewSettings.DEFAULT_SETTINGS,
      }),
    headOf: () => Effect.succeed(TRUNK_SHA),
    credential: () => Effect.succeed(hasKey ? Option.some({ onPlan: false }) : Option.none()),
    start,
  });

describe("a question's take over the runners' port", () => {
  it.effect(
    "a start the runner never answers ends a day past its asking: answered, nothing started after, nothing due",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);
        const store = yield* Store.ReviewStore;
        const id = yield* seedAsked;
        const { port, counted, takenBack } = makePort(store, { startsLost: { n: 100_000 } });
        // Each start asked, with the time it was asked at.
        const starts: Array<number> = [];
        let at = T0 + 1_000;
        const take = (now: number) =>
          takeWith(
            store,
            (ask, isPrivate) =>
              Effect.suspend(() => {
                starts.push(now);
                return port.review.answerFor(ask, isPrivate);
              }),
            true,
          )(now);
        // Taken each time the store says it is due, for two days.
        let last = yield* take(at);
        while (at < T0 + 2 * QUESTION_LIFE_MS) {
          const due = yield* store.dueAt(LEASE_MS);
          if (Option.isNone(due)) break;
          at = Math.max(due.value, at + 1);
          yield* TestClock.setTime(at);
          last = yield* take(at);
        }
        const q = Option.getOrThrow(yield* store.review(id)).questions[0];
        expect([last.kind, Option.getOrNull(q?.error ?? Option.none())]).toEqual([
          "errored",
          EXPIRED,
        ]);
        // No start asked once its day had passed; it ended within a day and a run's bound.
        expect(starts.every((t) => t < T0 + QUESTION_LIFE_MS)).toBe(true);
        expect(at).toBeLessThanOrEqual(T0 + QUESTION_LIFE_MS + NOT_YET_FOR_MS);
        // Nothing of it is due but its reply; settled, nothing at all.
        expect(yield* store.dueAt(LEASE_MS)).toEqual(Option.none());
        expect(yield* store.questionReplyDone(id, "q1")).toBe(true);
        // The review's own post, settled too.
        yield* store.postDone(id, Option.getOrThrow(yield* store.review(id)).ends, at);
        expect(yield* store.workDueAt(LEASE_MS, 0, at)).toEqual(Option.none());
        // Asked a minute apart for its whole day, each later start taking the earlier's count back.
        expect([counted.length - takenBack.length, starts.length]).toEqual([1, counted.length]);
      }).pipe(Effect.provide(Layer.fresh(stores))),
    // Drives 1,440 minute-by-minute SQLite + JobRunner takes (~3.4 s idle), which exceeds Vitest's
    // 5 s default when all 69 unit files run concurrently on CI.
    { timeout: 30_000 },
  );

  for (const [label, hasKey, full, why] of [
    ["no key", false, false, NO_KEY],
    ["the day's count used", true, true, "The repository's answers for today are used up."],
  ] as const)
    it.effect(
      `a retake while a run of it is under way is answered with none, nothing started: ${label}`,
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(T0);
          const store = yield* Store.ReviewStore;
          const sql = yield* SqlClient.SqlClient;
          const id = yield* seedAsked;
          const { port, getRunnerStarts } = makePort(store, { startsLost: { n: 1 } });
          expect((yield* takeWith(store, port.review.answerFor, true)(T0 + 1_000)).kind).toBe(
            "released",
          );
          expect(yield* store.attemptsAwaiting(id)).toHaveLength(1);
          if (full) {
            const other = yield* store.startReview(
              8 as PrNumber,
              "b".repeat(40),
              "main",
              Option.none(),
              Option.none(),
              T0,
            );
            for (let n = 1; n <= QUESTION_LIMITS.perDay; n++)
              yield* sql`INSERT INTO review_attempts
                  (review, kind, question, attempt, awaited_at, concluded_at)
                VALUES (${other.id}, 'answer', 'q9', ${n}, ${T0 + 2_000}, ${T0 + 2_000})`;
          }
          const retakeAt = T0 + 1_000 + RETRY_AFTER_MS;
          yield* TestClock.setTime(retakeAt);
          const second = yield* takeWith(store, port.review.answerFor, hasKey)(retakeAt);
          expect(second).toMatchObject({ kind: "errored", why: expect.stringContaining(why) });
          expect(getRunnerStarts()).toBe(0);
        }).pipe(Effect.provide(Layer.fresh(stores))),
    );
});
