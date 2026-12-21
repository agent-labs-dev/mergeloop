// A PR can return to a head with its own concluded review. Its view must keep the gate's
// post-specific hold even when a later head has a review with the same status.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber, RepoName, Review, ReviewSettings } from "@mergeloop/core";
import { GitHub } from "@mergeloop/github";
import { repoLanes } from "@mergeloop/handlers";
import { reviewHold } from "@mergeloop/review";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const REPO = Option.getOrThrow(RepoName.parse("o/r"));
const PR = 7 as PrNumber;
const NOW = 1_800_000_000_000;
const stores = Store.layer.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })));
const github = Layer.succeed(GitHub, {
  unresolvedThreads: () => Effect.succeed(0),
} as unknown as GitHub["Service"]);

const seed = (head: string, givenUp: boolean, now: number) =>
  Effect.gen(function* () {
    const store = yield* Store.ReviewStore;
    yield* store.startReview(PR, head, "main", Option.none(), Option.none(), now);
    const claimed = Option.getOrThrow(yield* store.claimReview(600_000, now + 1));
    yield* store.finishReview(
      claimed.id,
      claimed.claim,
      {
        status: "changes",
        error: Option.none(),
        refused: false,
        ranOut: Option.none(),
        summary: "changes required",
        findings: [
          Schema.decodeUnknownSync(Review.Judged)({
            id: "f1",
            kind: "other",
            title: "Fix the change",
            file: "a.ts",
            line: 1,
            confidence: 100,
            lean: "change",
            finding: "The change fails its test",
            asked: false,
            sent_back: true,
            threaded: !givenUp,
            bar: 60,
          }),
        ],
        asked: [],
      },
      now + 2,
    );
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("UPDATE reviews SET post_due = 0, post_ended = ? WHERE id = ?", [
      givenUp ? "given_up" : null,
      claimed.id,
    ]);
  });

describe("a returned head's post-specific hold in the lane view", () => {
  for (const givenUp of [true, false])
    it.effect(
      `agrees with the gate when the current head's post ${givenUp ? "was given up" : "went out"} and a newer head's post ended differently`,
      () =>
        Effect.gen(function* () {
          yield* seed("h2", givenUp, NOW - 20_000);
          yield* seed("h3", !givenUp, NOW - 10_000);
          // The author returns the PR to h2. The tick correctly selects h2's own review.
          const gate = yield* reviewHold({
            repo: REPO,
            trunk: "main",
            review: { ...ReviewSettings.DEFAULT_SETTINGS, enabled: true },
            stacked: false,
            heads: [[PR, "h2", givenUp ? 0 : 1]],
            now: NOW,
            step: { decide: () => true, record: () => {}, writeRows: () => {} },
          });
          const hold = Option.getOrThrow(gate.hold);
          expect(hold.kind).toBe(givenUp ? "review_unposted" : "review_changes");
          const lane = Schema.decodeUnknownSync(Lane.Lane)({
            entries: [{ number: PR, priority: false, state: { Held: hold } }],
            merging: null,
          });
          yield* (yield* Store.RepoStore).saveLane("main", lane);
          const shown = yield* repoLanes(REPO);
          expect(shown[0]?.entries[0]?.hold?.reason).toBe(hold.kind);
        }).pipe(Effect.provide(Layer.mergeAll(stores, github))),
    );
});
