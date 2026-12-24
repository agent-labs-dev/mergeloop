// The take of a question put to the agent, over the real store: what each way it ends writes, that
// no claim is left held where it is given back, and when the question is taken again.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoConfig, Review, ReviewSettings } from "@mergeloop/core";
import {
  GitHubBudgetExceeded,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
} from "@mergeloop/github";
import { defaultSettings } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  DAY_USED,
  EXPIRED,
  MOVED_ON,
  NO_LONGER_HOLDS,
  NOT_LATEST,
  NOT_TOLD_RUN,
  NOT_TOLD_TO_MERGE,
  OTHER_BRANCH,
  PR_GONE,
  QUESTION_LIFE_MS,
  type QuestionAsk,
  type QuestionDeps,
  questionTake,
} from "../src/Questions.ts";
import { QUESTION_LIMITS } from "../src/Replies.ts";
import {
  LEASE_MS,
  LIMIT_UNTOLD_MS,
  NOT_YET_FOR_MS,
  RETRY_AFTER_MS,
  type StartAnswer,
} from "../src/Worker.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const PR = 7 as PrNumber;
const HEAD = "a".repeat(40);
const T0 = 1_700_000_000_000;
const NOW = T0 + 1_000;

const judged = (id: string, sentBack: boolean) =>
  Schema.decodeUnknownSync(Review.Judged)({
    id,
    kind: "other",
    title: `title ${id}`,
    confidence: 90,
    lean: "change",
    finding: `what ${id} found`,
    suggestion: `the change ${id} asks for`,
    unsure: `what ${id} could not tell`,
    sent_back: sentBack,
    asked: !sentBack,
    threaded: true,
    bar: 50,
  });

/** A review of `pr` at `head`, concluded `status` with `findings`, asked about `f1`: its id. */
const asked = (
  o: { status?: "asks" | "changes"; pr?: PrNumber; head?: string; text?: string } = {},
) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const status = o.status ?? "changes";
    yield* store.startReview(o.pr ?? PR, o.head ?? HEAD, "main", Option.none(), Option.none(), T0);
    const c = Option.getOrThrow(yield* store.claimReview(0, T0 + 1));
    const findings = [judged("f1", status === "changes"), judged("f2", status === "changes")];
    const done = {
      status,
      error: Option.none(),
      refused: false,
      ranOut: Option.none(),
      summary: "s",
      findings,
      asked: [],
    };
    yield* store.concludeReview(
      c.id,
      { kind: "claim", claim: c.claim },
      { kind: "done", done, settles: [] },
      T0 + 2,
    );
    // Asked as a thread's reply is: its text cut to the store's cap.
    yield* store.askQuestion(
      c.id,
      "f1",
      o.text ?? "@mergeloop why?",
      "bo",
      T0 + 3,
      QUESTION_LIMITS,
    );
    return c.id;
  });

/** The review's claim as the store holds it, and its first question. */
const held = (id: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [r] = yield* sql<{ claim: number; claimed_at: number | null; retry_at: number | null }>`
      SELECT claim, claimed_at, retry_at FROM reviews WHERE id = ${id}`;
    const [q] = yield* sql<{ answer: string | null; error: string | null; reply_due: number }>`
      SELECT answer, error, reply_due FROM review_questions WHERE review = ${id} AND id = 'q1'`;
    return { ...r, ...q };
  });

const PULL = {
  head: HEAD,
  fork: false,
  base: "main",
  trunk: "main",
  private: false,
  changedFiles: 1,
};

/** The take over the real store: each read as `o` gives it, every start and read logged. */
const take = (
  o: {
    pull?: Partial<typeof PULL> | Error;
    told?: boolean;
    key?: boolean;
    /** The key is a plan's login. */
    plan?: boolean;
    start?: StartAnswer | Error;
    /** Whether a start that is not yet records its run as awaited, as one the runner holds. */
    records?: boolean;
    /** The store's writes as these answer them, where given: a claim over meanwhile. */
    writes?: Partial<Pick<QuestionDeps["store"], "answerQuestion" | "releaseQuestion">>;
  } = {},
) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const seen: Array<string> = [];
    const asks: Array<QuestionAsk> = [];
    const privately: Array<boolean> = [];
    const deps: QuestionDeps = {
      place: { installationId: 1, repoId: 2, publicUrl: "https://example.com" },
      repo: "o/r",
      store: { ...store, ...o.writes },
      pull: () =>
        Effect.suspend(() => {
          seen.push("pull");
          return o.pull instanceof Error
            ? Effect.fail(o.pull)
            : Effect.succeed({ ...PULL, ...o.pull });
        }),
      told: () =>
        Effect.sync(() => {
          seen.push("told");
          return (o.told ?? true)
            ? {
                requested: true as const,
                settings: defaultSettings(),
                bars: ReviewSettings.DEFAULT_SETTINGS,
              }
            : { requested: false as const };
        }),
      headOf: (branch) =>
        Effect.sync(() => {
          seen.push(`head ${branch}`);
          return "b".repeat(40);
        }),
      credential: () =>
        Effect.sync(() => {
          seen.push("key");
          return (o.key ?? true) ? Option.some({ onPlan: o.plan === true }) : Option.none();
        }),
      start: (ask, isPrivate) =>
        Effect.gen(function* () {
          seen.push("start");
          asks.push(ask);
          privately.push(isPrivate);
          if (o.start instanceof Error) return yield* Effect.fail(o.start);
          const a = o.start ?? { kind: "started" };
          if (a.kind === "started" || (a.kind === "not yet" && o.records === true))
            yield* store.attemptAwaited(
              { review: ask.review, kind: "answer", question: ask.question, attempt: ask.attempt },
              NOW,
            );
          return a;
        }),
    };
    return { run: questionTake(deps), seen, asks, privately, deps };
  });

describe("a question for the agent, taken", () => {
  it.effect("is none, nothing read, with no question open", () =>
    Effect.gen(function* () {
      const t = yield* take();
      expect(yield* t.run(NOW)).toEqual({ kind: "none" });
      expect(t.seen).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "begins its answer's run on the review's head, with its finding and text, its claim the attempt",
    () =>
      Effect.gen(function* () {
        const id = yield* asked();
        const t = yield* take();
        expect(yield* t.run(NOW)).toEqual({ kind: "started", review: id, question: "q1" });
        expect(t.seen).toEqual(["pull", "told", "key", "head main", "start"]);
        const [ask] = t.asks;
        const claim = (yield* held(id)).claim;
        expect(ask).toMatchObject({
          repo: "o/r",
          pr: PR,
          review: id,
          attempt: claim,
          head: HEAD,
          trunk: "main",
          onto: "b".repeat(40),
          below: null,
          fork: false,
          onPlan: false,
          question: "q1",
          text: "@mergeloop why?",
          sentBack: true,
        });
        expect(ask?.finding.id).toBe("f1");
        // Its claim stays held for the run's delivery.
        expect((yield* held(id)).claimed_at).toBe(NOW);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("asks a fork's or a layer's, its head the review's, onto the base it merges onto", () =>
    Effect.gen(function* () {
      const id = yield* asked();
      // A fork's head as its GraphQL lags it: not checked. A stack's layer: below its base.
      const t = yield* take({
        pull: { fork: true, head: "c".repeat(40), base: "layer", private: true },
      });
      expect((yield* t.run(NOW)).kind).toBe("started");
      expect(t.seen).toEqual(["pull", "told", "key", "head layer", "start"]);
      expect(t.asks[0]).toMatchObject({
        review: id,
        head: HEAD,
        trunk: "main",
        fork: true,
        below: "layer",
        settings: Schema.encodeSync(RepoConfig.RepoSettings)(defaultSettings()),
      });
      expect(t.privately).toEqual([true]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("writes nothing where its claim is found over as it ends", () =>
    Effect.gen(function* () {
      const id = yield* asked();
      const over = { kind: "lost", review: id, question: "q1" };
      const ended = yield* take({
        told: false,
        writes: { answerQuestion: () => Effect.succeed(false) },
      });
      expect(yield* ended.run(NOW)).toEqual(over);
      const given = yield* take({
        start: { kind: "for now", why: "down" },
        writes: { releaseQuestion: () => Effect.succeed(false) },
      });
      expect(yield* given.run(NOW + LEASE_MS)).toEqual(over);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is answered, nothing read, about a finding its review does not have", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
      const c = Option.getOrThrow(yield* store.claimReview(0, T0 + 1));
      yield* store.concludeReview(
        c.id,
        { kind: "claim", claim: c.claim },
        {
          kind: "done",
          done: {
            status: "changes",
            error: Option.none(),
            refused: false,
            ranOut: Option.none(),
            summary: "s",
            findings: [judged("f1", true)],
            asked: [],
          },
          settles: [],
        },
        T0 + 2,
      );
      yield* store.addQuestion(c.id, "f9", "@mergeloop which?", "bo", T0 + 3);
      const t = yield* take();
      expect(yield* t.run(NOW)).toEqual({
        kind: "errored",
        review: c.id,
        question: "q1",
        why: NO_LONGER_HOLDS,
      });
      expect(t.seen).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("carries the question's text as the store kept it: cut to its cap", () =>
    Effect.gen(function* () {
      yield* asked({ text: `@mergeloop ${"é".repeat(3_000)}` });
      const t = yield* take();
      yield* t.run(NOW);
      const text = t.asks[0]?.text ?? "";
      expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(
        Store.QUESTION_CAPS.question,
      );
      expect(text.endsWith("…")).toBe(true);
    }).pipe(Effect.provide(stores)),
  );

  for (const [label, o, why, reads] of [
    ["its head moved", { pull: { head: "c".repeat(40) } }, MOVED_ON, ["pull"]],
    ["the PR merging into another branch", { pull: { trunk: "next" } }, OTHER_BRANCH, ["pull"]],
    ["the PR no longer told to merge", { told: false }, NOT_TOLD_TO_MERGE, ["pull", "told"]],
    [
      "no key",
      { key: false },
      "No model API key in the workspace's settings for Anthropic: the agent cannot answer.",
      ["pull", "told", "key"],
    ],
    [
      "the runner refusing it for good",
      { start: { kind: "refused", why: "not a request it takes" } },
      "not a request it takes",
      ["pull", "told", "key", "head main", "start"],
    ],
  ] as const)
    it.effect(
      `is answered with why there is none, its reply owed, its claim given back: ${label}`,
      () =>
        Effect.gen(function* () {
          const id = yield* asked();
          const t = yield* take(o);
          expect(yield* t.run(NOW)).toEqual({ kind: "errored", review: id, question: "q1", why });
          expect(t.seen).toEqual(reads);
          expect(yield* held(id)).toMatchObject({
            claimed_at: null,
            answer: null,
            error: why,
            reply_due: 1,
          });
          // No run counted: none recorded.
          expect(yield* (yield* Store.ReviewStore).attemptsAwaiting(id)).toEqual([]);
        }).pipe(Effect.provide(stores)),
    );

  it.effect(
    "is answered, its reply owed, without a read, where a newer review of its PR stands",
    () =>
      Effect.gen(function* () {
        const id = yield* asked();
        yield* (yield* Store.ReviewStore).startReview(
          PR,
          "c".repeat(40),
          "main",
          Option.none(),
          Option.none(),
          T0 + 5,
        );
        const t = yield* take();
        expect(yield* t.run(NOW)).toEqual({
          kind: "errored",
          review: id,
          question: "q1",
          why: NOT_LATEST,
        });
        expect(t.seen).toEqual([]);
        expect(yield* held(id)).toMatchObject({
          claimed_at: null,
          error: NOT_LATEST,
          reply_due: 1,
        });
      }).pipe(Effect.provide(stores)),
  );

  it.effect("is answered with no reply owed, nothing read, where its finding no longer holds", () =>
    Effect.gen(function* () {
      const id = yield* asked();
      // Withdrawn, the review still sends f2 back.
      yield* (yield* Store.ReviewStore).withdrawFinding(id, "f1", "wrong", T0 + 5);
      const t = yield* take();
      expect(yield* t.run(NOW)).toEqual({
        kind: "errored",
        review: id,
        question: "q1",
        why: NO_LONGER_HOLDS,
      });
      expect(t.seen).toEqual([]);
      expect(yield* held(id)).toMatchObject({
        claimed_at: null,
        error: NO_LONGER_HOLDS,
        reply_due: 0,
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is held to the day's count asking counts, but for itself", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const sql = yield* SqlClient.SqlClient;
      const id = yield* asked();
      const other = yield* asked({ pr: 8 as PrNumber, head: "d".repeat(40) });
      // One run short of the day's limit, with this question and another still to run.
      for (let n = 1; n <= QUESTION_LIMITS.perDay - 2; n++)
        yield* sql`INSERT INTO review_attempts (review, kind, question, attempt, awaited_at)
          VALUES (${other}, 'answer', 'q9', ${n}, ${NOW})`;
      // Asking counts the runs and both questions: the day is full.
      expect(yield* store.questionsToday(NOW, 0, "")).toBe(QUESTION_LIMITS.perDay);
      // The take counts the runs and the other question: one short, so it starts.
      expect(yield* store.questionsToday(NOW, id, "q1")).toBe(QUESTION_LIMITS.perDay - 1);
      const t = yield* take();
      expect((yield* t.run(NOW)).kind).toBe("started");
      // A run more, another's: the next question's take finds the day used, and starts nothing.
      yield* sql`INSERT INTO review_attempts (review, kind, question, attempt, awaited_at)
        VALUES (${other}, 'answer', 'q9', ${QUESTION_LIMITS.perDay}, ${NOW})`;
      const second = yield* take({ pull: { head: "d".repeat(40) } });
      expect(yield* second.run(NOW + 1)).toEqual({
        kind: "errored",
        review: other,
        question: "q1",
        why: DAY_USED,
      });
      expect(second.seen).toEqual(["pull", "told"]);
      expect(yield* held(other)).toMatchObject({ claimed_at: null, error: DAY_USED, reply_due: 1 });
    }).pipe(Effect.provide(stores)),
  );

  for (const [label, failure, until] of [
    [
      "GitHub's limit, until it lifts",
      new GitHubRateLimited({ until: DateTime.makeUnsafe(NOW + 90_000) }),
      Option.some(NOW + 90_000),
    ],
    ["the wake's budget spent, until the next wake", new GitHubBudgetExceeded(400), Option.none()],
  ] as const)
    it.effect(`gives its claim back on ${label}, and says the limit`, () =>
      Effect.gen(function* () {
        const id = yield* asked();
        const t = yield* take({ pull: failure });
        expect(yield* t.run(NOW)).toEqual({ kind: "limited", review: id, question: "q1", until });
        expect(yield* held(id)).toMatchObject({
          claimed_at: null,
          retry_at: Option.getOrElse(until, () => NOW + LIMIT_UNTOLD_MS),
          error: null,
          reply_due: 0,
        });
      }).pipe(Effect.provide(stores)),
    );

  it.effect("gives its claim back on a limit its start meets", () =>
    Effect.gen(function* () {
      const id = yield* asked();
      const t = yield* take({ start: new GitHubBudgetExceeded(400) });
      expect(yield* t.run(NOW)).toEqual({
        kind: "limited",
        review: id,
        question: "q1",
        until: Option.none(),
      });
      expect(yield* held(id)).toMatchObject({ claimed_at: null, retry_at: NOW + LIMIT_UNTOLD_MS });
    }).pipe(Effect.provide(stores)),
  );

  for (const [label, o, why] of [
    ["a read that failed", { pull: new GitHubFailed({ reason: "502" }) }, "502"],
    [
      "a start that failed",
      { start: new Error("the runner dropped the call") },
      "the runner dropped the call",
    ],
    ["the runner at capacity", { start: { kind: "at capacity", why: "AtCapacity" } }, "AtCapacity"],
    ["the runner failing for now", { start: { kind: "for now", why: "down" } }, "down"],
    [
      "a run the runner cannot yet tell",
      { start: { kind: "not yet", why: "taking it" } },
      "taking it",
    ],
  ] as const)
    it.effect(`gives its claim back a minute on, the question still open: ${label}`, () =>
      Effect.gen(function* () {
        const id = yield* asked();
        const t = yield* take(o);
        expect(yield* t.run(NOW)).toEqual({ kind: "released", review: id, question: "q1", why });
        expect(yield* held(id)).toMatchObject({
          claimed_at: null,
          retry_at: NOW + RETRY_AFTER_MS,
          answer: null,
          error: null,
          reply_due: 0,
        });
      }).pipe(Effect.provide(stores)),
    );

  it.effect("is answered once its newest run stays untold past the longest a run takes", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const id = yield* asked();
      const first = yield* take();
      yield* first.run(NOW);
      // Its run recorded at NOW: the lease runs out, and the runner cannot say. Another
      // question's run, newer, is not its own; its own older one is not its newest.
      yield* store.askQuestion(id, "f2", "@mergeloop and this?", "bo", NOW, QUESTION_LIMITS);
      yield* SqlClient.SqlClient.pipe(
        Effect.flatMap(
          (sql) => sql`INSERT INTO review_attempts (review, kind, question, attempt, awaited_at)
            VALUES (${id}, 'answer', 'q2', 9, ${NOW + 5}), (${id}, 'answer', 'q1', 1, ${T0})`,
        ),
      );
      const notYet = { start: { kind: "not yet", why: "taking it" } } as const;
      const within = yield* take(notYet);
      expect((yield* within.run(NOW + NOT_YET_FOR_MS - 1)).kind).toBe("released");
      yield* SqlClient.SqlClient.pipe(
        Effect.flatMap((sql) => sql`UPDATE reviews SET retry_at = NULL WHERE id = ${id}`),
      );
      const past = yield* take(notYet);
      expect(yield* past.run(NOW + NOT_YET_FOR_MS)).toEqual({
        kind: "errored",
        review: id,
        question: "q1",
        why: NOT_TOLD_RUN,
      });
      expect(yield* held(id)).toMatchObject({ error: NOT_TOLD_RUN, reply_due: 1 });
      expect((yield* store.attemptsAwaiting(id)).length).toBe(3);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("changes nothing where its claim is found over", () =>
    Effect.gen(function* () {
      const id = yield* asked();
      const t = yield* take({ start: { kind: "lost", why: "a later claim" } });
      expect(yield* t.run(NOW)).toEqual({ kind: "lost", review: id, question: "q1" });
      expect(yield* held(id)).toMatchObject({
        claimed_at: NOW,
        retry_at: null,
        error: null,
        reply_due: 0,
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "is taken again once its claim's wait runs out, or its lease where none gave it back",
    () =>
      Effect.gen(function* () {
        const id = yield* asked();
        // Given back a minute on: not before.
        yield* (yield* take({ start: { kind: "for now", why: "down" } })).run(NOW);
        expect((yield* (yield* take()).run(NOW + RETRY_AFTER_MS - 1)).kind).toBe("none");
        // Taken, then nothing more: a take stopped between its claim and its run's start.
        const crashed = yield* (yield* Store.ReviewStore).claimQuestion(
          LEASE_MS,
          NOW + RETRY_AFTER_MS,
        );
        const claim = Option.getOrThrow(crashed)[0].claim;
        const at = NOW + RETRY_AFTER_MS;
        expect((yield* (yield* take()).run(at + LEASE_MS - 1)).kind).toBe("none");
        // Its lease past: taken again under a new claim, its run's attempt a new one.
        const again = yield* take();
        expect((yield* again.run(at + LEASE_MS)).kind).toBe("started");
        expect(again.asks.map((a) => a.attempt)).toEqual([claim + 1]);
        expect((yield* held(id)).claim).toBe(claim + 1);
      }).pipe(Effect.provide(stores)),
  );

  it.effect("is never taken, nor due, on a review that no longer takes questions", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const id = yield* asked({ status: "asks" });
      const none = { answers: new Map(), by: "bo", note: "", status: "approved" } as const;
      expect(yield* store.answerReview(id, none, T0 + 5)).toBe(true);
      const t = yield* take();
      expect(yield* t.run(NOW)).toEqual({ kind: "none" });
      expect(t.seen).toEqual([]);
      expect(yield* store.dueAt(LEASE_MS)).toEqual(Option.none());
      // Its own post sent: nothing else is owed.
      yield* SqlClient.SqlClient.pipe(
        Effect.flatMap((sql) => sql`UPDATE reviews SET post_due = 0 WHERE id = ${id}`),
      );
      expect(yield* store.workDueAt(LEASE_MS, 0, NOW)).toEqual(Option.none());
      expect((yield* store.owedDue).questionOpen).toBe(false);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "is taken again within the day's count after a run of it the runner could not yet tell, and that run's answer is kept",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const sql = yield* SqlClient.SqlClient;
        const other = yield* asked({ pr: 8 as PrNumber, head: "d".repeat(40) });
        yield* sql`UPDATE review_questions SET answer = 'done' WHERE review = ${other}`;
        // One run short of the day's limit, all of them another's, concluded.
        for (let n = 1; n < QUESTION_LIMITS.perDay; n++)
          yield* sql`INSERT INTO review_attempts
              (review, kind, question, attempt, awaited_at, concluded_at)
            VALUES (${other}, 'answer', 'q1', ${n}, ${NOW}, ${NOW})`;
        const id = yield* asked();
        // Its run recorded, the runner unable to say: given back.
        const first = yield* take({ start: { kind: "not yet", why: "taking it" }, records: true });
        expect((yield* first.run(NOW)).kind).toBe("released");
        const claim = first.asks[0]?.attempt ?? -1;
        // Taken again: its own run, not yet concluded, does not count against it.
        expect(yield* store.questionsToday(NOW + RETRY_AFTER_MS, id, "q1")).toBe(
          QUESTION_LIMITS.perDay - 1,
        );
        const again = yield* take();
        expect(yield* again.run(NOW + RETRY_AFTER_MS)).toEqual({
          kind: "started",
          review: id,
          question: "q1",
        });
        // The first run delivers: its answer is the question's.
        expect(
          yield* store.answerDelivered(
            { review: id, kind: "answer", question: "q1", attempt: claim },
            { kind: "answered", text: "It is capped upstream.", withdraws: Option.none() },
            NOW + 2 * RETRY_AFTER_MS,
          ),
        ).toEqual({ kind: "answered" });
        expect(yield* held(id)).toMatchObject({
          answer: "It is capped upstream.",
          error: null,
          reply_due: 1,
        });
      }).pipe(Effect.provide(stores)),
  );

  it.effect("keeps a refusal's text cut to the store's cap on a whole code point", () =>
    Effect.gen(function* () {
      const id = yield* asked();
      const t = yield* take({ start: { kind: "refused", why: "é".repeat(750) } });
      const out = yield* t.run(NOW);
      const why = out.kind === "errored" ? (out.why ?? "") : "";
      const bytes = new TextEncoder().encode(why).length;
      expect([out.kind, bytes <= Store.QUESTION_CAPS.error, why.endsWith("…")]).toEqual([
        "errored",
        true,
        true,
      ]);
      expect(yield* held(id)).toMatchObject({ claimed_at: null, error: why, reply_due: 1 });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is answered for good, no reply owed, where GitHub has no such PR", () =>
    Effect.gen(function* () {
      const id = yield* asked();
      const t = yield* take({ pull: new GitHubNotFound({ what: "pull 7", pr: PR }) });
      expect(yield* t.run(NOW)).toEqual({
        kind: "errored",
        review: id,
        question: "q1",
        why: PR_GONE,
      });
      expect(yield* held(id)).toMatchObject({ claimed_at: null, error: PR_GONE, reply_due: 0 });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("gives its claim back where what was not found is not the PR", () =>
    Effect.gen(function* () {
      const id = yield* asked();
      for (const missing of [
        new GitHubNotFound({ what: "ref heads/main" }),
        new GitHubNotFound({ what: "pull 8", pr: 8 }),
      ]) {
        const t = yield* take({ pull: missing });
        expect((yield* t.run(NOW + RETRY_AFTER_MS * (missing.pr === undefined ? 0 : 1))).kind).toBe(
          "released",
        );
      }
      expect(yield* held(id)).toMatchObject({ error: null, reply_due: 0 });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("still says a limit where the store cannot give its claim back", () =>
    Effect.gen(function* () {
      const id = yield* asked();
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      const t = yield* take({
        pull: new GitHubBudgetExceeded(400),
        writes: {
          releaseQuestion: () =>
            Effect.fail(new Store.StoreError({ message: "store unavailable" })),
        },
      });
      expect(yield* t.run(NOW).pipe(Effect.provide(logged))).toEqual({
        kind: "limited",
        review: id,
        question: "q1",
        until: Option.none(),
      });
      const warned = logs.filter((l) => l.includes("could not be kept"));
      expect(warned.length).toBe(1);
      for (const field of ["level=WARN", `review=${id}`, "question=q1", "store unavailable"])
        expect(warned[0]).toContain(field);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("says a newer review stands before that its finding no longer holds", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const id = yield* asked();
      yield* store.withdrawFinding(id, "f1", "wrong", T0 + 5);
      yield* store.startReview(PR, "c".repeat(40), "main", Option.none(), Option.none(), T0 + 6);
      expect(yield* (yield* take()).run(NOW)).toMatchObject({ kind: "errored", why: NOT_LATEST });
      expect(yield* held(id)).toMatchObject({ error: NOT_LATEST, reply_due: 1 });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("says the head moved before that the PR merges into another branch", () =>
    Effect.gen(function* () {
      yield* asked();
      const t = yield* take({ pull: { head: "c".repeat(40), trunk: "next" } });
      expect(yield* t.run(NOW)).toMatchObject({ kind: "errored", why: MOVED_ON });
    }).pipe(Effect.provide(stores)),
  );

  /** Asked at `T0 + 3`, as `asked` asks it. */
  const ASKED = T0 + 3;
  /** A run of q1 recorded at `at`, not concluded. */
  const running = (id: number, at: number, attempt = 1) =>
    SqlClient.SqlClient.pipe(
      Effect.flatMap(
        (sql) => sql`INSERT INTO review_attempts (review, kind, question, attempt, awaited_at)
          VALUES (${id}, 'answer', 'q1', ${attempt}, ${at})`,
      ),
    );

  it.effect("is answered, nothing read, once a day has passed since it was asked", () =>
    Effect.gen(function* () {
      const id = yield* asked();
      const before = yield* take();
      expect((yield* before.run(ASKED + QUESTION_LIFE_MS - 1)).kind).toBe("started");
      yield* SqlClient.SqlClient.pipe(
        Effect.flatMap((sql) => sql`DELETE FROM review_attempts WHERE review = ${id}`),
      );
      yield* SqlClient.SqlClient.pipe(
        Effect.flatMap(
          (sql) => sql`UPDATE reviews SET claimed_at = NULL, retry_at = NULL WHERE id = ${id}`,
        ),
      );
      const past = yield* take();
      expect(yield* past.run(ASKED + QUESTION_LIFE_MS)).toEqual({
        kind: "errored",
        review: id,
        question: "q1",
        why: EXPIRED,
      });
      expect(past.seen).toEqual([]);
      expect(yield* held(id)).toMatchObject({ claimed_at: null, error: EXPIRED, reply_due: 1 });
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "waits past a day while a run of it is under way, and not once that run is past its bound",
    () =>
      Effect.gen(function* () {
        const id = yield* asked();
        const late = ASKED + QUESTION_LIFE_MS + 10;
        // Recorded just within the longest a run may stay untold: under way, so taken on.
        yield* running(id, late - NOT_YET_FOR_MS + 1);
        const within = yield* take({ start: { kind: "not yet", why: "taking it" } });
        expect((yield* within.run(late)).kind).toBe("released");
        expect(within.seen).toEqual(["pull", "told", "key", "head main", "start"]);
        // A minute on, that run is past its bound: nothing is under way, and the day has passed.
        const past = yield* take();
        expect(yield* past.run(late + RETRY_AFTER_MS)).toMatchObject({
          kind: "errored",
          why: EXPIRED,
        });
        expect(past.seen).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "is not under way where its run was recorded the longest a run may stay untold ago",
    () =>
      Effect.gen(function* () {
        const id = yield* asked();
        const late = ASKED + QUESTION_LIFE_MS;
        yield* running(id, late - NOT_YET_FOR_MS);
        expect(yield* (yield* take()).run(late)).toMatchObject({ kind: "errored", why: EXPIRED });
      }).pipe(Effect.provide(stores)),
  );

  it.effect("counts a day from its review's own time where it keeps no time asked", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const id = yield* asked();
      yield* SqlClient.SqlClient.pipe(
        Effect.flatMap(
          (sql) => sql`UPDATE review_questions SET asked_at = NULL WHERE review = ${id}`,
        ),
      );
      const created = yield* SqlClient.SqlClient.pipe(
        Effect.flatMap(
          (sql) => sql<{ at: number }>`SELECT created_at AS at FROM reviews WHERE id = ${id}`,
        ),
      );
      const at = created[0]?.at ?? -1;
      expect(yield* store.questionAskedAt(id, "q1")).toBe(at);
      expect(yield* (yield* take()).run(at + QUESTION_LIFE_MS)).toMatchObject({
        kind: "errored",
        why: EXPIRED,
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("says a day has passed before that a newer review stands", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const id = yield* asked();
      yield* store.startReview(PR, "c".repeat(40), "main", Option.none(), Option.none(), T0 + 6);
      expect(yield* (yield* take()).run(ASKED + QUESTION_LIFE_MS)).toMatchObject({
        kind: "errored",
        review: id,
        why: EXPIRED,
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "while a run of it is under way, goes to the start without a key or within the day's count",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const id = yield* asked();
        yield* running(id, NOW - 1);
        // No key: the start is asked all the same, as no plan's.
        const keyless = yield* take({ key: false });
        expect((yield* keyless.run(NOW)).kind).toBe("started");
        expect(keyless.seen).toEqual(["pull", "told", "key", "head main", "start"]);
        expect(keyless.asks[0]?.onPlan).toBe(false);
        // The day's count reached, by others' runs: the start is asked all the same.
        const other = yield* asked({ pr: 8 as PrNumber, head: "d".repeat(40) });
        for (let n = 1; n <= QUESTION_LIMITS.perDay; n++)
          yield* sql`INSERT INTO review_attempts
              (review, kind, question, attempt, awaited_at, concluded_at)
            VALUES (${other}, 'answer', 'q9', ${n}, ${NOW}, ${NOW})`;
        yield* sql`UPDATE reviews SET claimed_at = NULL WHERE id = ${id}`;
        expect(
          yield* (yield* Store.ReviewStore).questionsToday(NOW, id, "q1"),
        ).toBeGreaterThanOrEqual(QUESTION_LIMITS.perDay);
        const counted = yield* take();
        expect((yield* counted.run(NOW + 1)).kind).toBe("started");
        // With nothing under way, each holds again.
        yield* sql`DELETE FROM review_attempts WHERE review = ${id}`;
        yield* sql`UPDATE reviews SET claimed_at = NULL WHERE id = ${id}`;
        expect(yield* (yield* take({ key: false })).run(NOW + 2)).toMatchObject({
          kind: "errored",
          why: DAY_USED,
        });
      }).pipe(Effect.provide(stores)),
  );

  for (const [label, o, why] of [
    ["a newer review stands", "newer", NOT_LATEST],
    ["the head moved", { pull: { head: "c".repeat(40) } }, MOVED_ON],
    ["another branch", { pull: { trunk: "next" } }, OTHER_BRANCH],
    ["no longer told to merge", { told: false }, NOT_TOLD_TO_MERGE],
    ["its finding no longer holds", "withdrawn", NO_LONGER_HOLDS],
  ] as const)
    it.effect(`while a run of it is under way, is still answered with none where ${label}`, () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const id = yield* asked();
        yield* running(id, NOW - 1);
        if (o === "newer")
          yield* store.startReview(
            PR,
            "c".repeat(40),
            "main",
            Option.none(),
            Option.none(),
            T0 + 6,
          );
        if (o === "withdrawn") yield* store.withdrawFinding(id, "f1", "wrong", T0 + 6);
        const t = yield* take(typeof o === "string" ? {} : o);
        expect(yield* t.run(NOW)).toMatchObject({ kind: "errored", why });
      }).pipe(Effect.provide(stores)),
    );

  it.effect(
    "keeps an answer delivered while it reads its runs: the day's answer with none writes nothing",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const id = yield* asked();
        // A run of it, past its bound, delivers as the take reads its runs.
        yield* running(id, NOW - NOT_YET_FOR_MS, 1);
        const at = { review: id, kind: "answer", question: "q1", attempt: 1 } as const;
        const deps = yield* take();
        const racing = questionTake({
          ...deps.deps,
          store: {
            ...deps.deps.store,
            attemptsAwaiting: (review) =>
              Effect.tap(store.attemptsAwaiting(review), () =>
                store.answerDelivered(
                  at,
                  { kind: "answered", text: "It is capped.", withdraws: Option.none() },
                  ASKED + QUESTION_LIFE_MS,
                ),
              ),
          },
        });
        expect((yield* racing(ASKED + QUESTION_LIFE_MS)).kind).toBe("lost");
        expect(yield* held(id)).toMatchObject({
          answer: "It is capped.",
          error: null,
          reply_due: 1,
        });
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "while a run of it is under way and no key is set, starts nothing where that run delivers meanwhile",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const id = yield* asked();
        yield* running(id, NOW - 1, 1);
        const at = { review: id, kind: "answer", question: "q1", attempt: 1 } as const;
        const deps = (yield* take({ key: false })).deps;
        const asks: Array<number> = [];
        const racing = questionTake({
          ...deps,
          // The run delivers while the PR is read.
          pull: (pr) =>
            Effect.andThen(
              store.answerDelivered(
                at,
                { kind: "answered", text: "It is capped.", withdraws: Option.none() },
                NOW,
              ),
              deps.pull(pr),
            ),
          // The requester's start asks nothing under a claim that is over.
          start: (ask) =>
            Effect.gen(function* () {
              asks.push(ask.attempt);
              const holds = yield* store.attemptHolds({
                review: ask.review,
                kind: "answer",
                question: ask.question,
                attempt: ask.attempt,
              });
              return holds
                ? ({ kind: "started" } as const)
                : ({ kind: "lost", why: "its claim is over" } as const);
            }),
        });
        expect((yield* racing(NOW)).kind).toBe("lost");
        expect(asks).toHaveLength(1);
        expect(yield* held(id)).toMatchObject({ answer: "It is capped.", error: null });
      }).pipe(Effect.provide(stores)),
  );

  it.effect("writes nothing past its day where its review was approved meanwhile", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const id = yield* asked({ status: "asks" });
      const deps = (yield* take()).deps;
      const racing = questionTake({
        ...deps,
        store: {
          ...deps.store,
          questionAskedAt: (review, question) =>
            Effect.tap(store.questionAskedAt(review, question), () =>
              store.answerReview(
                review,
                { answers: new Map(), by: "bo", note: "", status: "approved" },
                ASKED + QUESTION_LIFE_MS,
              ),
            ),
        },
      });
      expect((yield* racing(ASKED + QUESTION_LIFE_MS)).kind).toBe("lost");
      expect(yield* held(id)).toMatchObject({ answer: null, error: null, reply_due: 0 });
    }).pipe(Effect.provide(stores)),
  );

  it("waits a day for a question's answer", () => {
    expect(QUESTION_LIFE_MS).toBe(24 * 60 * 60 * 1000);
  });

  it.effect("is not under way by another question's run", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const id = yield* asked();
      yield* store.askQuestion(id, "f2", "@mergeloop and this?", "bo", T0 + 4, QUESTION_LIMITS);
      const late = ASKED + QUESTION_LIFE_MS;
      yield* SqlClient.SqlClient.pipe(
        Effect.flatMap(
          (sql) => sql`INSERT INTO review_attempts (review, kind, question, attempt, awaited_at)
            VALUES (${id}, 'answer', 'q2', 1, ${late - 1})`,
        ),
      );
      expect(yield* (yield* take()).run(late)).toMatchObject({
        kind: "errored",
        question: "q1",
        why: EXPIRED,
      });
    }).pipe(Effect.provide(stores)),
  );

  it.effect("asks the start as a plan's where the key is a plan's login", () =>
    Effect.gen(function* () {
      yield* asked();
      const t = yield* take({ plan: true });
      expect((yield* t.run(NOW)).kind).toBe("started");
      expect(t.asks[0]?.onPlan).toBe(true);
    }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "gives its claim back where its start records a fresh run and cannot yet tell it, though an older one is past its bound",
    () =>
      Effect.gen(function* () {
        const id = yield* asked();
        // An older run of it, past its bound: nothing is under way as the retake begins.
        yield* running(id, NOW - NOT_YET_FOR_MS, 1);
        const t = yield* take({ start: { kind: "not yet", why: "taking it" }, records: true });
        expect((yield* t.run(NOW)).kind).toBe("released");
        expect(yield* held(id)).toMatchObject({ error: null, reply_due: 0 });
      }).pipe(Effect.provide(stores)),
  );
});
