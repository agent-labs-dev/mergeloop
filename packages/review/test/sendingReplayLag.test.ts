import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, Review } from "@mergeloop/core";
import { type CommentedThread, GitHubFailed } from "@mergeloop/github";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type PostSends, sending } from "../src/Sending.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const T0 = 1_000_000;
const PR = 7 as PrNumber;
const HEAD = "a".repeat(40);

it.effect(
  "replay does not settle before recording an accepted review's threads when its answer was lost",
  () =>
    Effect.gen(function* () {
      const store = yield* Store.ReviewStore;
      const repo = yield* Store.RepoStore;
      const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
      const claim = Option.getOrThrow(yield* store.claimReview(600_000, T0));
      const finding = Schema.decodeUnknownSync(Review.Judged)({
        id: "f1",
        kind: "other",
        title: "The loop never ends",
        file: "src/a.rs",
        line: 3,
        confidence: 90,
        lean: "change",
        finding: "the loop never ends",
        unsure: "",
        checked: ["the loop"],
        would_clear: "a bound",
        suggestion: "bound it",
        asked: false,
        sent_back: true,
        bar: 50,
      });
      expect(
        yield* store.concludeReview(
          r.id,
          { kind: "claim", claim: claim.claim },
          {
            kind: "done",
            done: {
              status: "changes",
              error: Option.none(),
              refused: false,
              ranOut: Option.none(),
              summary: "one finding",
              findings: [finding],
              asked: [],
            },
            settles: [],
          },
          T0,
        ),
      ).toBe(true);

      const reviews: Array<string> = [];
      const acceptedThreads: Array<CommentedThread> = [];
      let writes = 0;
      let lagging = true;
      const deps: PostSends = {
        repo: Option.getOrThrow(RepoName.parse("o/r")),
        mention: Effect.succeed("@mergeloop"),
        store,
        pull: () =>
          Effect.succeed({
            head: HEAD,
            fork: false,
            base: "main",
            trunk: "main",
            private: false,
            changedFiles: 1,
            author: Option.some("ada"),
          }),
        // Still told to merge.
        told: () => Effect.succeed({ requested: true } as never),
        pullHead: () => Effect.succeed(HEAD),
        // GitHub's reviews endpoint has caught up, but its threads query has not.
        threads: () => Effect.sync(() => (lagging ? [] : [...acceptedThreads])),
        ourReviews: () => Effect.sync(() => ({ ours: [...reviews], others: [] })),
        firstFile: () => Effect.succeed(Option.some("src/a.rs")),
        reviewLines: (_pr, _head, _verdict, body, comments) =>
          Effect.suspend(() => {
            writes++;
            reviews.push(body);
            for (const [i, comment] of comments.entries())
              acceptedThreads.push({
                id: `T${i}`,
                commentId: i + 1,
                resolved: false,
                comments: [{ body: comment.body, ours: true }],
              });
            return Effect.fail(new GitHubFailed({ reason: "502: the write's answer was lost" }));
          }),
        reply: () => Effect.void,
        resolve: () => Effect.void,
        request: () => Effect.void,
        dismiss: () => Effect.void,
        settle: Store.postDoneSaying(store, repo),
      };
      const s = sending(deps);
      expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 1)).kind).toBe("left owed");
      expect(acceptedThreads).toHaveLength(1);
      expect(yield* store.postsDue).toEqual([{ review: r.id, end: 1 }]);
      yield* s.sendPost({ review: r.id, end: 1 }, T0 + 2);
      expect(writes).toBe(1);
      // Recover the line-comment placement from the accepted review, or leave the post owed
      // until its threads can be reconciled. Settling with threaded=false loses it forever.
      if ((yield* store.postsDue).length === 0)
        expect(Option.getOrThrow(yield* store.review(r.id)).findings[0]?.threaded).toBe(true);
      lagging = false;
      if ((yield* store.postsDue).length > 0)
        expect((yield* s.sendPost({ review: r.id, end: 1 }, T0 + 3)).kind).toBe("posted");
      expect(writes).toBe(1);
      expect(yield* store.postsDue).toEqual([]);
      expect(Option.getOrThrow(yield* store.review(r.id)).findings[0]?.threaded).toBe(true);
    }).pipe(Effect.provide(stores)),
);
