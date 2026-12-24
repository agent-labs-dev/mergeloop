// A question taken again while an earlier run of it is still awaited, that run's answer delivered
// around the retake: whichever the store keeps first stands, and the other writes nothing.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, Review, ReviewSettings } from "@mergeloop/core";
import { defaultSettings } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { questionTake } from "../src/Questions.ts";
import { QUESTION_LIMITS } from "../src/Replies.ts";
import { LEASE_MS } from "../src/Worker.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const PR = 7 as PrNumber;
const HEAD = "a".repeat(40);
const NOW = 1_700_000_000_000;
const AT = NOW + 60_000;
const NO_KEY =
  "No model API key in the workspace's settings for Anthropic: the agent cannot answer.";

/**
 * A review of PR 7 that sent f1 and f2 back, asked about f1; that question taken, its run
 * recorded, its start uncertain and its claim given back: its run may still deliver.
 */
const retaking = Effect.gen(function* () {
  const store = yield* Store.ReviewStore;
  yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), NOW);
  const r = Option.getOrThrow(yield* store.claimReview(0, NOW));
  const findings = ["f1", "f2"].map((id) =>
    Schema.decodeUnknownSync(Review.Judged)({
      id,
      kind: "other",
      title: id,
      confidence: 90,
      lean: "change",
      finding: "A finding sent back to the author",
      sent_back: true,
      asked: false,
      threaded: true,
      bar: 50,
    }),
  );
  const done = {
    status: "changes" as const,
    error: Option.none(),
    refused: false,
    ranOut: Option.none(),
    summary: "Two findings",
    findings,
    asked: [],
  };
  yield* store.concludeReview(
    r.id,
    { kind: "claim", claim: r.claim },
    { kind: "done", done, settles: [] },
    NOW,
  );
  yield* store.askQuestion(r.id, "f1", "@mergeloop why?", "maint", NOW, QUESTION_LIMITS);
  const [first] = Option.getOrThrow(yield* store.claimQuestion(LEASE_MS, NOW));
  const attempt = { review: r.id, kind: "answer", question: "q1", attempt: first.claim } as const;
  yield* store.attemptAwaited(attempt, NOW);
  yield* store.releaseQuestion(r.id, first.claim, 60_000, NOW);
  return { store, id: r.id, attempt };
});

/** The retake, with no key for the model: `meanwhile` runs while it reads the PR. */
const retake = (
  store: Store.ReviewStore["Service"],
  meanwhile: Effect.Effect<void, unknown> = Effect.void,
) =>
  questionTake({
    place: { installationId: 1, repoId: 2, publicUrl: "https://example.com" },
    repo: "o/r",
    store,
    pull: () =>
      Effect.as(meanwhile, {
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
    credential: () => Effect.succeed(Option.none()),
    headOf: () => Effect.succeed("b".repeat(40)),
    start: () => Effect.die("no key: nothing starts"),
  })(AT);

/** What the store keeps of the question and the reply it owes. */
const kept = (store: Store.ReviewStore["Service"], id: number) =>
  Effect.gen(function* () {
    const r = Option.getOrThrow(yield* store.review(id));
    const q = Option.getOrThrow(Option.fromNullishOr(r.questions[0]));
    return {
      answer: Option.getOrNull(q.answer),
      error: Option.getOrNull(q.error),
      replies: (yield* store.owedDue).replies,
      withdrawn: r.findings.find((f) => f.finding.id === "f1")?.withdrawn,
    };
  });

const ANSWER: Store.AnswerDelivered = {
  kind: "answered",
  text: "VERDICT: withdrawn",
  withdraws: Option.some("wrong"),
};

describe("a question taken again while an earlier run of it may deliver", () => {
  it.effect(
    "keeps an answer delivered while the retake reads GitHub: the retake writes nothing, the withdrawal's reply stands",
    () =>
      Effect.gen(function* () {
        const { store, id, attempt } = yield* retaking;
        const delivered = Effect.flatMap(store.answerDelivered(attempt, ANSWER, AT), (out) =>
          Effect.sync(() => expect(out).toEqual({ kind: "withdrew", finding: "f1" })),
        );
        expect((yield* retake(store, delivered)).kind).toBe("lost");
        expect(yield* kept(store, id)).toEqual({
          answer: "VERDICT: withdrawn",
          error: null,
          replies: [{ review: id, question: "q1", withdrew: true, owedAt: AT }],
          withdrawn: true,
        });
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "keeps the retake's answer with none where it came first: the earlier run's answer after it changes nothing",
    () =>
      Effect.gen(function* () {
        const { store, id, attempt } = yield* retaking;
        expect(yield* retake(store)).toEqual({
          kind: "errored",
          review: id,
          question: "q1",
          why: NO_KEY,
        });
        expect(yield* store.answerDelivered(attempt, ANSWER, AT + 1)).toEqual({
          kind: "unchanged",
        });
        expect(yield* kept(store, id)).toEqual({
          answer: null,
          error: NO_KEY,
          replies: [{ review: id, question: "q1", withdrew: false, owedAt: AT }],
          withdrawn: false,
        });
        // The run's record is concluded all the same: its count stands, as a run's that ran.
        expect(yield* store.attemptsAwaiting(id)).toEqual([]);
      }).pipe(Effect.provide(stores)),
  );
});
