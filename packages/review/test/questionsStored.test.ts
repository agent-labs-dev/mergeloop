// A question for the agent heard in a thread and kept by the store itself: what the store keeps is
// decided on the review as it is when the question is kept, not as it was read before GitHub's.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, Review } from "@mergeloop/core";
import type { ReviewThread } from "@mergeloop/github";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type RepliesDeps, replies } from "../src/Replies.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const PR = 7 as PrNumber;
const T0 = 1_700_000_000_000;

const judged = (id: string, asked: boolean) =>
  Schema.decodeUnknownSync(Review.Judged)({
    id,
    kind: "other",
    title: `title ${id}`,
    confidence: 90,
    lean: "change",
    finding: "f",
    sent_back: !asked,
    asked,
    threaded: true,
    bar: 50,
  });

/** A review of the PR, concluded with `findings`: its id. */
const concluded = (status: "asks" | "changes", findings: ReadonlyArray<Review.Judged>) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    yield* store.startReview(PR, "a".repeat(40), "main", Option.none(), Option.none(), T0);
    const c = Option.getOrThrow(yield* store.claimReview(0, T0 + 1));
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
    return c.id;
  });

const thread = (finding: string, reply: string, resolvedBy?: string): ReviewThread => ({
  id: `T_${finding}`,
  resolved: resolvedBy !== undefined,
  resolvedBy: Option.fromNullishOr(resolvedBy),
  commentId: 1,
  body: `a finding\n\n${Review.FINDING_MARKS[0]}${Review.threadTitle(`title ${finding}`)} -->`,
  reply: Option.some({ login: "bo", body: reply }),
});

/** The step over the real store, its GitHub reads `threads`, each a writer's. */
const step = (store: Store.ReviewStore["Type"], threads: RepliesDeps["threads"]) =>
  replies({
    agentAnswers: true,
    replied: () => Effect.succeed([PR]),
    stillReplied: () => Effect.succeed([]),
    pace: Effect.succeed(undefined),
    setPace: () => Effect.void,
    repo: "o/r",
    replies: () =>
      Effect.succeed([
        { gen: 1, delivery: "d1", heardAt: T0 + 100, fact: { kind: "thread", pr: PR, by: "bo" } },
      ]),
    clear: (k) => Effect.succeed(k.length),
    expire: () => Effect.succeed(0),
    store,
    pull: () =>
      Effect.succeed({ now: { trunk: "main" } as never, author: Option.some("ada"), standing: [] }),
    askedAt: () => Effect.succeed(Option.some(T0)),
    told: () => Effect.succeed({ requested: true } as never),
    threads,
    canWrite: () => Effect.succeed(true),
    mention: Effect.succeed("@mergeloop"),
    comment: () => Effect.void,
  })(T0 + 200);

describe("a question for the agent, kept by the store", () => {
  it.effect("is kept nowhere once its finding is withdrawn while its thread is read", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const id = yield* concluded("changes", [judged("f1", false)]);
      const out = yield* step(store, () =>
        Effect.gen(function* () {
          // Another call on the repo withdraws the finding while GitHub is read.
          yield* store.withdrawFinding(id, "f1", "wrong", T0 + 150);
          return [thread("f1", "@mergeloop why?")];
        }),
      );
      expect(out).toEqual([{ kind: "dropped", pr: PR, why: "no question for the agent" }]);
      expect(Option.getOrThrow(yield* store.review(id)).questions).toEqual([]);
    }).pipe(Effect.provide(stores)),
  );

  it.effect("is kept about a finding sent back once its threads settle the review to changes", () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const id = yield* concluded("asks", [judged("f1", true), judged("s1", false)]);
      const out = yield* step(store, () =>
        Effect.succeed([
          thread("f1", "looks fine", "bo"),
          thread("s1", "@mergeloop this is capped upstream"),
        ]),
      );
      expect(out).toEqual([{ kind: "answered", pr: PR, status: "changes" }]);
      const after = Option.getOrThrow(yield* store.review(id));
      expect([after.status, after.questions.map((q) => [q.finding, q.question, q.by])]).toEqual([
        "changes",
        [["s1", "@mergeloop this is capped upstream", "bo"]],
      ]);
    }).pipe(Effect.provide(stores)),
  );
});
