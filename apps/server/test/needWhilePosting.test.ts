// What `next_need` answers of a PR held by its review while that review's post is owed, over the
// repository object's real read (`objectNeed`): it waits, whatever owed the post (the review's end,
// or its author's retry), and answers the review's own need once the post is settled. Each step is
// asked with the need seen before as `after`, as the agent's loop asks.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type Hold, Lane, type PrNumber, RepoName } from "@mergeloop/core";
import { retryPostForAuthor } from "@mergeloop/review";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { TestClock } from "effect/testing";
import { decide } from "../../../packages/handlers/src/needDecide.ts";
import { pullStates } from "../../../packages/handlers/src/pullStatus.ts";
import { REPO_ID } from "../src/Delivery.ts";
import { objectNeed } from "../src/RepoQueue.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const HEAD = "a".repeat(40);
const T0 = 1_800_000_000_000;

const ON = {
  state: "on",
  installed: true,
  has_config: true,
  override: null,
  config_error: null,
  hold: null,
  missing_key: null,
} as const;

/**
 * PR `top` queued and held by its review as `hold`, as a PR or as stack `stack`'s top layer: the
 * hold the tick saves.
 */
const queued = (top: number, stack?: number, hold: Hold.Hold = { kind: "reviewing" }) =>
  Effect.flatMap(Store.RepoStore, (store) =>
    store.saveLane("main", {
      ...Lane.emptyLane,
      entries: [
        Schema.decodeUnknownSync(Lane.Entry)({
          number: stack ?? top,
          priority: false,
          state: {
            Held: stack === undefined ? hold : { kind: "layer", number: top, hold },
          },
          layers: stack === undefined ? [] : [stack + 1, top],
        }),
      ],
    }),
  );

/** PR `pr`'s review at `HEAD`, concluded as `status`: its post owed. */
const concluded = (pr: number, status: "changes" | "approved", head = HEAD) =>
  Effect.gen(function* () {
    const reviews = yield* Store.ReviewStore;
    const repo = yield* Store.RepoStore;
    yield* reviews.startReview(pr as PrNumber, head, "main", Option.none(), Option.none(), T0);
    const c = Option.getOrThrow(yield* reviews.claimReview(600_000, T0));
    expect(
      yield* reviews.concludeReview(
        c.id,
        { kind: "claim", claim: c.claim },
        {
          kind: "done",
          done: {
            status,
            error: Option.none(),
            refused: false,
            ranOut: Option.none(),
            summary: "s",
            findings: [],
            asked: [],
          },
          settles: [],
        },
        T0 + 1,
      ),
    ).toBe(true);
    if (status === "changes")
      yield* repo.record(pr as PrNumber, "review-sent-back", "sent 1 of 1 things back", T0 + 1);
    return c.id;
  });
const sentBack = (pr: number) => concluded(pr, "changes");

/** Its post, as the sender settles it: posted, or given up, saying so. */
const settled = (pr: number, id: number, how: "posted" | "given up", at: number) =>
  Effect.gen(function* () {
    const reviews = yield* Store.ReviewStore;
    const [due] = (yield* reviews.postsDue).filter((p) => p.review === id);
    if (due === undefined) return yield* Effect.die("no post owed");
    expect(
      yield* reviews.postDone(id, due.end, at, how === "posted" ? undefined : "given_up"),
    ).toBe(true);
    if (how === "given up")
      yield* (yield* Store.RepoStore).record(
        pr as PrNumber,
        "review-post-given-up",
        "its post was given up",
        at,
        `given-up:${id}:${due.end}:${due.round}`,
      );
  });

/** The need of PR `pr` as `next_need` decides it from the object's read, `after` seen. */
const needOf = (pr: number, after: string | null) =>
  Effect.gen(function* () {
    const store = yield* Store.RepoStore;
    const got = yield* store.transaction(objectNeed(42, "o/r", pr, 50));
    const [status] = pullStates(REPO, "https://m.example", ON, got.read, [pr]);
    if (status === undefined) return yield* Effect.die("no status");
    const d = yield* decide(
      status,
      Option.none(),
      got.events,
      Option.fromNullishOr(got.enqueued),
      Option.none(),
      Option.fromNullishOr(after),
      got.read.posting,
      got.read.answering,
    );
    return { kind: d.need.kind, unposted: d.need.unposted ?? false, layer: d.need.layer, id: d.id };
  });

const UNPOSTED: Hold.Hold = { kind: "review_unposted" };
const CHANGES: Hold.Hold = { kind: "review_changes" };

describe("the need of a PR held by a review whose post is owed", () => {
  for (const stack of [undefined, 20])
    it.effect(
      `waits while it is owed, by its end or its author's retry, whichever hold the tick saved, then is the review's own: ${stack === undefined ? "a PR" : "a stack's layer"}`,
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(T0);
          yield* (yield* Store.RepoStore).setMeta(REPO_ID, "42");
          const pr = 7;
          // Asked of the stack's other layer: the layer its review holds names the need.
          const asked = stack === undefined ? pr : stack + 1;
          const layer = stack === undefined ? null : pr;
          yield* queued(pr, stack);
          // A stack's other layer approved, its post out.
          if (stack !== undefined)
            yield* settled(asked, yield* concluded(asked, "approved"), "posted", T0 + 1);
          const id = yield* sentBack(pr);
          // Concluded, its post not out yet: nothing on GitHub to work.
          const first = yield* needOf(asked, null);
          expect(first).toMatchObject({ kind: "wait", layer });
          // Given up, and the tick holds it as that: its author's retry, a need of its own.
          yield* settled(pr, id, "given up", T0 + 2);
          yield* queued(pr, stack, UNPOSTED);
          const given = yield* needOf(asked, first.id);
          expect(given).toMatchObject({ kind: "review_failed", unposted: true, layer });
          // The tick logs the hold: the same need.
          yield* (yield* Store.RepoStore).record(asked as PrNumber, "held", "x", T0 + 3);
          expect((yield* needOf(asked, given.id)).id).toBe(given.id);
          // Its author retries the post: before the tick, its saved hold still the post given
          // up, it waits, nothing on GitHub yet.
          yield* TestClock.setTime(T0 + 4);
          expect((yield* retryPostForAuthor(pr as PrNumber, HEAD, "main", 3)).kind).toBe("done");
          const owed = yield* needOf(asked, given.id);
          expect(owed).toMatchObject({ kind: "wait", layer });
          expect(owed.id).not.toBe(given.id);
          // The tick holds it as its review's own: still the same wait while the post is owed.
          yield* queued(pr, stack, CHANGES);
          expect(yield* needOf(asked, owed.id)).toEqual(owed);
          // Posted: the review's own need, its threads to work.
          yield* settled(pr, id, "posted", T0 + 5);
          const posted = yield* needOf(asked, owed.id);
          expect(posted).toMatchObject({ kind: "threads", unposted: false, layer });
          expect(posted.id).not.toBe(owed.id);
        }).pipe(Effect.provide(Layer.fresh(stores))),
    );

  it.effect("given up again after its author's retry: the retry's need, anew", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      yield* (yield* Store.RepoStore).setMeta(REPO_ID, "42");
      yield* queued(7, undefined, UNPOSTED);
      const id = yield* sentBack(7);
      yield* settled(7, id, "given up", T0 + 2);
      const given = yield* needOf(7, null);
      expect(given).toMatchObject({ kind: "review_failed", unposted: true });
      yield* TestClock.setTime(T0 + 4);
      expect((yield* retryPostForAuthor(7 as PrNumber, HEAD, "main", 3)).kind).toBe("done");
      const owed = yield* needOf(7, given.id);
      expect(owed.kind).toBe("wait");
      yield* settled(7, id, "given up", T0 + 5);
      const again = yield* needOf(7, owed.id);
      expect(again).toMatchObject({ kind: "review_failed", unposted: true });
      expect(again.id).not.toBe(given.id);
      expect(again.id).not.toBe(owed.id);
    }).pipe(Effect.provide(Layer.fresh(stores))),
  );

  it.effect(
    "an approval's post owed makes nothing wait: a PR back on an older head, held by its review, has its need",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);
        yield* (yield* Store.RepoStore).setMeta(REPO_ID, "42");
        // Sent back at the head it is back on, posted; the newer head's approval, its post owed.
        const back = yield* sentBack(7);
        yield* settled(7, back, "posted", T0 + 2);
        yield* concluded(7, "approved", "b".repeat(40));
        yield* queued(7, undefined, CHANGES);
        expect(yield* needOf(7, null)).toMatchObject({ kind: "threads" });
      }).pipe(Effect.provide(Layer.fresh(stores))),
  );
});

describe("the need of a PR held by a review whose agent answers a question in its threads", () => {
  it.effect(
    "waits while a question is unanswered or its reply owed, then is the review's own anew",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(T0);
        yield* (yield* Store.RepoStore).setMeta(REPO_ID, "42");
        const reviews = yield* Store.ReviewStore;
        yield* queued(7, undefined, CHANGES);
        const id = yield* sentBack(7);
        yield* settled(7, id, "posted", T0 + 2);
        const threads = yield* needOf(7, null);
        expect(threads.kind).toBe("threads");
        // A question for its agent: the PR waits on the answer.
        yield* reviews.addQuestion(id, "f1", "@mergeloop why?", "maint", T0 + 3);
        const waiting = yield* needOf(7, threads.id);
        expect(waiting).toMatchObject({ kind: "wait", layer: null });
        expect(waiting.id).not.toBe(threads.id);
        // Answered, its reply owed: still the same wait.
        const [taken] = Option.getOrThrow(yield* reviews.claimQuestion(0, T0 + 4));
        expect(
          yield* reviews.answerQuestion(
            id,
            taken.claim,
            "q1",
            { answer: "It holds." },
            T0 + 5,
            true,
          ),
        ).toBe(true);
        expect(yield* needOf(7, waiting.id)).toEqual(waiting);
        // Its reply settled, the answer logged: the review's own need, a new one.
        yield* reviews.questionReplyDone(id, "q1");
        yield* (yield* Store.RepoStore).record(
          7 as PrNumber,
          "review-answered",
          "answered q1 on f1",
          T0 + 6,
          `answered:${id}:q1`,
        );
        const after = yield* needOf(7, waiting.id);
        expect(after.kind).toBe("threads");
        expect(new Set([threads.id, waiting.id, after.id]).size).toBe(3);
      }).pipe(Effect.provide(Layer.fresh(stores))),
  );
});
