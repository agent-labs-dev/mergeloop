import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { expect, it } from "@effect/vitest";
import { type PrNumber, RepoName } from "@mergeloop/core";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { postMark } from "../src/Post.ts";
import { type PostSends, sending } from "../src/Sending.ts";

const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const T0 = 1_000_000;
const PR = 7 as PrNumber;
const HEAD = "a".repeat(40);

it.effect("an author's retry during the author read before the first write sends nothing", () =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    const repo = yield* Store.RepoStore;
    const r = yield* store.startReview(PR, HEAD, "main", Option.none(), Option.none(), T0);
    const claim = Option.getOrThrow(yield* store.claimReview(600_000, T0));
    expect(
      yield* store.concludeReview(
        r.id,
        { kind: "claim", claim: claim.claim },
        {
          kind: "done",
          done: {
            status: "failed",
            error: Option.some("the agent failed"),
            refused: false,
            ranOut: Option.none(),
            summary: "",
            findings: [],
            asked: ["mona"],
          },
          settles: [],
        },
        T0,
      ),
    ).toBe(true);

    const writes: Array<string> = [];
    const write = (name: string) => Effect.sync(() => void writes.push(name));
    const deps: PostSends = {
      repo: Option.getOrThrow(RepoName.parse("o/r")),
      mention: Effect.succeed("@mergeloop"),
      store,
      // The author comes from the PR's read now: the retry lands during that read.
      pull: () =>
        Effect.gen(function* () {
          expect(yield* store.retryAuthorReview(r.id, HEAD, "main", 5, T0 + 1)).toBe(true);
          return {
            head: HEAD,
            fork: false,
            base: "main",
            trunk: "main",
            private: false,
            changedFiles: 1,
            author: Option.some("ada"),
          };
        }),
      // Still told to merge.
      told: () => Effect.succeed({ requested: true } as never),
      pullHead: () => Effect.succeed(HEAD),
      threads: () => Effect.succeed([]),
      // An earlier pass sent the failed review, then failed before asking or settling.
      ourReviews: () =>
        Effect.succeed({ ours: [`the review failed\n${postMark(r.id, 1)}`], others: [] }),
      firstFile: () => Effect.succeed(Option.some("src/a.rs")),
      reviewLines: () => Effect.as(write("review"), "lines" as const),
      reply: () => write("reply"),
      resolve: () => write("resolve"),
      request: () => write("request"),
      dismiss: () => write("dismiss"),
      settle: Store.postDoneSaying(store, repo),
    };
    const result = yield* sending(deps).sendPost({ review: r.id, end: 1 }, T0 + 2);
    expect(Option.getOrThrow(yield* store.review(r.id)).status).toBe("pending");
    expect(writes).toEqual([]);
    expect(result.kind).toBe("not owed");
  }).pipe(Effect.provide(stores)),
);
