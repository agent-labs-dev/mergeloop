import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber, Review } from "@mergeloop/core";
import { GitHubRateLimited } from "@mergeloop/github";
import * as Store from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { conclusion, END_DUE_MS } from "../src/Conclusion.ts";
import { keptOf } from "../src/Deliveries.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const T0 = 1_000_000;
const HEAD = "h".repeat(40);
const RAN_OUT: Review.RanOut = {
  limit: "time",
  budget: {
    provider: "anthropic",
    model: "opus",
    effort: "high",
    depth: "standard",
    timeout_secs: 900,
    max_turns: 101,
  },
};

describe("a known exhausted budget when the conclusion gives up", () => {
  for (const origin of ["delivery", "carried"] as const)
    for (const failure of ["read", "limit"] as const)
      it.effect(`keeps the ${origin} budget after a day of ${failure} failures`, () =>
        Effect.gen(function* () {
          const store = yield* Store.ReviewStore;
          const repo = yield* Store.RepoStore;
          yield* store.startReview(7 as PrNumber, HEAD, "main", Option.none(), Option.none(), T0);
          const r = Option.getOrThrow(yield* store.claimReview(600_000, T0));
          const why = "ran out of time";
          if (origin === "delivery") {
            const at = { review: r.id, kind: "review", attempt: r.claim } as const;
            yield* store.attemptAwaited(at, T0);
            expect(
              yield* store.attemptDelivered(
                at,
                HEAD,
                keptOf({ kind: "ranOut", ranOut: RAN_OUT, why }, "main", null, []),
                { kind: "conclude" },
                T0 + 1,
              ),
            ).toBe("due");
          }
          const now = T0 + 1 + END_DUE_MS;
          const error =
            failure === "read"
              ? new Error("502 Bad Gateway")
              : new GitHubRateLimited({ until: DateTime.makeUnsafe(now + 60_000) });
          const c = conclusion({
            store,
            pull: () => Effect.fail(error),
            told: () => Effect.die("the failed pull stops the reads"),
            asked: () => Effect.die("a give-up asks nobody"),
            concluded: (review, by, end, said, time) =>
              Store.concludeSaying(store, repo)(review.id, by, end, time, said),
          });
          if (origin === "delivery") {
            expect((yield* c.concludeDue(now))[0]?.kind).toBe("concluded");
          } else {
            expect(
              (yield* c.concludeOwn(r, { why, refused: false, ranOut: RAN_OUT }, now)).kind,
            ).toBe("concluded");
          }
          // The failure to read GitHub does not restore a budget already known to be spent.
          expect(yield* store.retryAuthorReview(r.id, HEAD, "main", 5, now + 1)).toBe(false);
          expect(Option.getOrThrow(yield* store.review(r.id)).ranOut).toEqual(Option.some(RAN_OUT));
        }).pipe(Effect.provide(stores)),
      );
});
