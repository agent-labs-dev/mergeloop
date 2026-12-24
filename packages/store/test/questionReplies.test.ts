// An answer to a question, taken whole when it is delivered: matched by its attempt's record, kept
// bounded, acting only while its review is the PR's latest and asks or sends something back, and
// owing the reply the posts send.
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, Review, type ReviewStatus } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { clipUtf8 } from "../src/internal.ts";
import { QUESTION_CAPS, ReviewStore } from "../src/ReviewStore.ts";
import { exec, Stores, T0 } from "./support.ts";

const PR = 7 as PrNumber;
const LEASE = 45 * 60_000;
const get = <A>(o: Option.Option<A>): A => Option.getOrThrow(o);
const bytes = (s: string) => new TextEncoder().encode(s).length;

const judged = (id: string, how: "sent_back" | "asked") =>
  Schema.decodeUnknownSync(Review.Judged)({
    id,
    kind: "other",
    title: `title ${id}`,
    confidence: 90,
    lean: "change",
    finding: "f",
    sent_back: how === "sent_back",
    asked: how === "asked",
    threaded: true,
    bar: 50,
  });

/** PR 7's review of `head`, concluded `status` with `findings`: its id. */
const concluded = (
  head: string,
  status: ReviewStatus.ReviewStatus,
  findings: ReadonlyArray<Review.Judged>,
  at = T0,
) =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    yield* store.startReview(PR, head, "main", Option.none(), Option.none(), at);
    const c = get(yield* store.claimReview(LEASE, at + 1));
    const done = {
      status,
      error: Option.none(),
      refused: false,
      ranOut: Option.none(),
      summary: "s",
      findings,
      asked: status === "asks" ? ["mona"] : [],
    };
    expect(
      yield* store.concludeReview(
        c.id,
        { kind: "claim", claim: c.claim },
        { kind: "done", done, settles: [] },
        at + 2,
      ),
    ).toBe(true);
    return c.id;
  });

/** Question about `finding` of review `id`, asked, claimed, and its attempt awaited: the attempt. */
const asked = (id: number, finding: string, at = T0 + 10) =>
  Effect.gen(function* () {
    const store = yield* ReviewStore;
    const q = yield* store.addQuestion(id, finding, "why?", "ann", at);
    const [r] = get(yield* store.claimQuestion(LEASE, at + 1));
    expect(r.id).toBe(id);
    const attempt = { review: id, kind: "answer", question: q.id, attempt: r.claim } as const;
    yield* store.attemptAwaited(attempt, at + 2);
    return attempt;
  });

const answered = (text: string, withdraws = Option.none<Review.Outcome>()) =>
  ({ kind: "answered", text, withdraws }) as const;

const question = (id: number) =>
  exec(
    "SELECT answer, error, asked_at, reply_due, reply_owed_at, reply_withdrew FROM review_questions WHERE review = ?",
    id,
  );

describe("an answer's delivery", () => {
  it.effect("isTakenByItsAttemptsRecordWhateverTheReviewsClaimNow", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* concluded("h1", "changes", [judged("f1", "sent_back")]);
      const at = yield* asked(id, "f1");
      // Its claim run past: taken again, the review's claim moved on.
      expect(get(yield* store.claimQuestion(0, T0 + LEASE + 20))[0].claim).toBe(at.attempt + 1);
      expect(yield* store.answerDelivered(at, answered("It holds."), T0 + LEASE + 30)).toEqual({
        kind: "answered",
      });
      expect(yield* question(id)).toEqual([
        {
          answer: "It holds.",
          error: null,
          asked_at: T0 + 10,
          reply_due: 1,
          reply_owed_at: T0 + LEASE + 30,
          reply_withdrew: 0,
        },
      ]);
      expect(yield* exec("SELECT claimed_at FROM reviews WHERE id = ?", id)).toEqual([
        { claimed_at: null },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("concludesItsAttemptOnceAndNeverKeepsBothAnAnswerAndAnError", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* concluded("h1", "changes", [judged("f1", "sent_back")]);
      const at = yield* asked(id, "f1");
      expect(
        (yield* store.answerDelivered({ ...at, attempt: at.attempt + 9 }, answered("x"), T0 + 20))
          .kind,
      ).toBe("not awaited");
      // A later attempt of the same question begun while it was still open: taken again, its
      // review's claim moved on.
      const later = { ...at, attempt: get(yield* store.claimQuestion(0, T0 + 15))[0].claim };
      yield* store.attemptAwaited(later, T0 + 16);
      expect((yield* store.answerDelivered(at, answered("It holds."), T0 + 20)).kind).toBe(
        "answered",
      );
      const again = { kind: "failed", why: "the agent failed" } as const;
      expect((yield* store.answerDelivered(at, again, T0 + 30)).kind).toBe("replayed");
      // The later attempt delivered once the question has its answer: nothing changes.
      expect((yield* store.answerDelivered(later, again, T0 + 40)).kind).toBe("unchanged");
      expect(yield* question(id)).toMatchObject([{ answer: "It holds.", error: null }]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("withdrawsOnlyAFindingSentBackAndOwesTheReplyThatSaysSo", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* concluded("h1", "changes", [judged("f1", "sent_back")]);
      const at = yield* asked(id, "f1");
      const withdrawn = answered("It was wrong.\nVERDICT: withdrawn", Option.some("wrong"));
      expect(yield* store.answerDelivered(at, withdrawn, T0 + 20)).toEqual({
        kind: "withdrew",
        finding: "f1",
      });
      const r = get(yield* store.review(id));
      expect([r.status, r.findings[0]?.sent_back, r.findings[0]?.withdrawn]).toEqual([
        "approved",
        false,
        true,
      ]);
      expect(yield* question(id)).toMatchObject([{ reply_due: 1, reply_withdrew: 1 }]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("withdrawsAFindingAsIntendedWhereTheVerdictSaysSo", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* concluded("h1", "changes", [judged("f1", "sent_back")]);
      const at = yield* asked(id, "f1");
      const intended = answered(
        "It does what it means.\nVERDICT: intended",
        Option.some("intended"),
      );
      expect((yield* store.answerDelivered(at, intended, T0 + 20)).kind).toBe("withdrew");
      expect(get(yield* store.review(id)).findings[0]?.outcome).toEqual(Option.some("intended"));
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("answersAnAskedFindingWithoutWithdrawingItWhateverItsLastLine", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* concluded("h1", "asks", [judged("a1", "asked")]);
      const at = yield* asked(id, "a1");
      const withdrawn = answered("VERDICT: withdrawn", Option.some("wrong"));
      expect((yield* store.answerDelivered(at, withdrawn, T0 + 20)).kind).toBe("answered");
      const r = get(yield* store.review(id));
      expect([r.status, r.findings[0]?.asked, r.findings[0]?.withdrawn]).toEqual([
        "asks",
        true,
        false,
      ]);
      expect(yield* question(id)).toMatchObject([{ reply_due: 1, reply_withdrew: 0 }]);
    }).pipe(Effect.provide(Stores)),
  );

  for (const [label, moved] of [
    ["a newer head's review is the PR's latest", "newer"],
    ["its review no longer asks nor sends anything back", "approved"],
  ] as const)
    it.effect(`keepsTheAnswerAndDoesNothingElseWhere ${label}`, () =>
      Effect.gen(function* () {
        const store = yield* ReviewStore;
        const id = yield* concluded("h1", "changes", [judged("f1", "sent_back")]);
        const at = yield* asked(id, "f1");
        if (moved === "newer")
          yield* store.startReview(PR, "h2", "main", Option.none(), Option.none(), T0 + 15);
        else yield* exec("UPDATE reviews SET status = 'approved' WHERE id = ?", id);
        const withdrawn = answered("VERDICT: withdrawn", Option.some("wrong"));
        expect((yield* store.answerDelivered(at, withdrawn, T0 + 20)).kind).toBe("superseded");
        expect(yield* question(id)).toMatchObject([
          { answer: "VERDICT: withdrawn", reply_due: 0, reply_withdrew: 0 },
        ]);
        expect(get(yield* store.review(id)).findings[0]?.sent_back).toBe(true);
        expect((yield* store.owedDue).replies).toEqual([]);
      }).pipe(Effect.provide(Stores)),
    );

  it.effect("keepsAnAnswerOrAnErrorPastItsCapBoundedNeverRefused", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const one = yield* concluded("h1", "changes", [judged("f1", "sent_back")]);
      const long = `${"é".repeat(QUESTION_CAPS.answer)}`;
      expect(
        (yield* store.answerDelivered(yield* asked(one, "f1"), answered(long), T0 + 20)).kind,
      ).toBe("answered");
      const [kept] = (yield* question(one)) as Array<{ answer: string }>;
      expect(bytes(kept?.answer ?? "")).toBeLessThanOrEqual(QUESTION_CAPS.answer);
      expect(kept?.answer.endsWith("…")).toBe(true);
      yield* exec("UPDATE reviews SET number = 8 WHERE id = ?", one);
      const two = yield* concluded("h2", "changes", [judged("f1", "sent_back")], T0 + 100);
      const why = "🙂".repeat(QUESTION_CAPS.error);
      expect(
        (yield* store.answerDelivered(
          yield* asked(two, "f1", T0 + 110),
          { kind: "failed", why },
          T0 + 120,
        )).kind,
      ).toBe("answered");
      const [failed] = (yield* question(two)) as Array<{ error: string }>;
      expect(bytes(failed?.error ?? "")).toBeLessThanOrEqual(QUESTION_CAPS.error);
    }).pipe(Effect.provide(Stores)),
  );
});

describe("an answer's reply owed", () => {
  it.effect("isListedWithThePostsInOneReadTriedThenDoneOnce", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* concluded("h1", "changes", [judged("f1", "sent_back")]);
      const at = yield* asked(id, "f1");
      yield* store.answerDelivered(at, answered("It holds."), T0 + 20);
      const owed = yield* store.owedDue;
      // The review's own post is owed too, from its conclusion.
      expect(owed.posts.map((p) => p.review)).toEqual([id]);
      expect(owed.replies).toEqual([
        { review: id, question: "q1", withdrew: false, owedAt: T0 + 20 },
      ]);
      expect(yield* store.questionReplyTried(id, "q1", T0 + 30)).toBe(true);
      expect((yield* store.owedDue).replies[0]?.triedAt).toBe(T0 + 30);
      expect(yield* store.questionReplyDone(id, "q1")).toBe(true);
      expect(yield* store.questionReplyDone(id, "q1")).toBe(false);
      expect(yield* store.questionReplyTried(id, "q1", T0 + 40)).toBe(false);
      expect((yield* store.owedDue).replies).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("listsThePostsOwedAsPostsDueListsThem", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const one = yield* concluded("h1", "changes", [judged("f1", "sent_back")]);
      yield* exec("UPDATE reviews SET number = 8 WHERE id = ?", one);
      const two = yield* concluded("h2", "changes", [judged("f1", "sent_back")], T0 + 100);
      // One begun and tried; one dropped and owed again at a later round.
      yield* store.postBegun(one, 1);
      yield* store.postTried(one, 1, T0 + 50);
      yield* store.postDone(two, 1, T0 + 110, "dropped");
      yield* store.reowePost(two, T0 + 120);
      const owed = yield* store.owedDue;
      expect(owed.posts).toEqual(yield* store.postsDue);
      expect(owed.posts).toEqual([
        { review: one, end: 1, triedAt: T0 + 50, begun: true },
        { review: two, end: 1, round: 1, owedAt: T0 + 120 },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("fallsDueAsAPostDoesAndNotOnceDone", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* concluded("h1", "changes", [judged("f1", "sent_back")]);
      const at = yield* asked(id, "f1");
      // The review's post settled: only the reply is owed.
      yield* store.postDone(id, 1, T0 + 5);
      yield* store.answerDelivered(at, answered("It holds."), T0 + 20);
      expect(yield* store.workDueAt(LEASE, 60_000, T0 + 21)).toEqual(Option.some(0));
      yield* store.questionReplyTried(id, "q1", T0 + 30);
      expect(yield* store.workDueAt(LEASE, 60_000, T0 + 31)).toEqual(Option.some(T0 + 60_030));
      yield* store.questionReplyDone(id, "q1");
      expect(yield* store.workDueAt(LEASE, 60_000, T0 + 32)).toEqual(Option.none());
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("countsTheAnswerRunsBegunSinceATime", () =>
    Effect.gen(function* () {
      const store = yield* ReviewStore;
      const id = yield* concluded("h1", "changes", [judged("f1", "sent_back")]);
      expect(yield* store.questionRunsSince(T0)).toBe(0);
      yield* asked(id, "f1", T0 + 10);
      expect(yield* store.questionRunsSince(T0)).toBe(1);
      expect(yield* store.questionRunsSince(T0 + 12)).toBe(1);
      expect(yield* store.questionRunsSince(T0 + 13)).toBe(0);
      // A review's own attempt is no answer run.
      yield* exec(
        "INSERT INTO review_attempts (review, kind, question, attempt, awaited_at) VALUES (?, 'review', '', 98, ?)",
        id,
        T0 + 14,
      );
      expect(yield* store.questionRunsSince(T0 + 13)).toBe(0);
    }).pipe(Effect.provide(Stores)),
  );
});

describe("a text kept bounded", () => {
  it("is cut on a whole code point, with a mark where it was cut, or kept whole", () => {
    expect(clipUtf8("abc", 3)).toBe("abc");
    expect(clipUtf8("abcdef", 5)).toBe("ab…");
    expect(clipUtf8("éé", 4)).toBe("éé");
    expect(clipUtf8("ééé", 5)).toBe("é…");
    expect(clipUtf8("ééé", 6)).toBe("ééé");
    expect(clipUtf8("🙂🙂🙂", 9)).toBe("🙂…");
  });
});
