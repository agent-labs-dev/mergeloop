import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName, ReviewSettings } from "@mergeloop/core";
import { GitHubBudgetExceeded, GitHubRateLimited } from "@mergeloop/github";
import { defaultSettings } from "@mergeloop/queue";
import * as Store from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { endKey } from "../src/Keys.ts";
import { POST_OWED_MS, type PostSends, sendDue, sending } from "../src/Sending.ts";
import { postPass, settle } from "../src/Wiring.ts";

const T0 = 1_000_000;
const PR = 7 as PrNumber;
const HEAD = "a".repeat(40);
const {
  "17_review_post_begun": _17,
  "18_review_post_reowe": _18,
  "19_review_trunk": _19,
  "20_review_question_replies": _20,
  ...before
} = Store.Migrations.migrations;
const stores = Layer.mergeAll(Store.ReviewStore.layer, Store.RepoStore.layer).pipe(
  Layer.provideMerge(Layer.effectDiscard(Store.Migrations.migrateWith(before))),
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

describe("posts owed across the begun-mark upgrade", () => {
  for (const by of ["github", "budget"] as const)
    it.effect(`retries a pre-upgrade post held by ${by} when it lifts past the bound`, () =>
      Effect.gen(function* () {
        const store = yield* Store.ReviewStore;
        const repo = yield* Store.RepoStore;
        const sql = yield* SqlClient.SqlClient;
        // An ended review as main persisted it, before the new column existed.
        const [r] = yield* sql<{ id: number }>`INSERT INTO reviews
          (number, head_sha, status, error, ends, post_due, created_at, updated_at)
          VALUES (${PR}, ${HEAD}, 'failed', 'run failed', 1, 1, ${T0}, ${T0}) RETURNING id`;
        if (r === undefined) return yield* Effect.die("review was not inserted");
        yield* repo.record(PR, "review-failed", "run failed", T0, endKey(r.id, 1));

        let limited = true;
        let posted = 0;
        const deps: PostSends = {
          store,
          repo: Option.getOrThrow(RepoName.parse("o/r")),
          mention: Effect.succeed("@mergeloop"),
          pull: () =>
            Effect.suspend(() =>
              limited
                ? Effect.fail(
                    by === "github"
                      ? new GitHubRateLimited({
                          until: DateTime.makeUnsafe(T0 + POST_OWED_MS + 1),
                        })
                      : new GitHubBudgetExceeded(400),
                  )
                : Effect.succeed({
                    head: HEAD,
                    fork: false,
                    base: "main",
                    trunk: "main",
                    private: false,
                    changedFiles: 1,
                    author: Option.some("ada"),
                  }),
            ),
          told: () =>
            Effect.succeed({
              requested: true,
              settings: defaultSettings(),
              bars: ReviewSettings.DEFAULT_SETTINGS,
            }),
          pullHead: () => Effect.succeed(HEAD),
          threads: () => Effect.succeed([]),
          ourReviews: () => Effect.succeed({ ours: [], others: [] }),
          firstFile: () => Effect.succeed(Option.some("a.ts")),
          reviewLines: () =>
            Effect.sync(() => {
              posted++;
              return "lines" as const;
            }),
          reply: () => Effect.void,
          resolve: () => Effect.void,
          request: () => Effect.void,
          dismiss: () => Effect.void,
          settle: settle(store, repo),
        };
        const sends = sending(deps);
        // Main's listing and its absence of a begun write, on the pre-17 database. Its
        // limited branch leaves post_tried_at null, unlike an ordinary failed try.
        const legacy = {
          ...postPass(store, repo),
          postsDue: sql<{ id: number; ends: number }>`
            SELECT id, ends FROM reviews WHERE post_due = 1`.pipe(
            Effect.map((rows) => rows.map((row) => ({ review: row.id, end: row.ends }))),
          ),
          begun: () => Effect.succeed(true),
        };
        // Before the upgrade the store has none of the columns this change reads a review with:
        // the review as main kept it, for the try main made.
        const asMain: Store.ReviewRecord = {
          id: r.id,
          number: PR,
          headSha: HEAD,
          sinceHead: Option.none(),
          diffId: Option.none(),
          trunk: Option.none(),
          status: "failed",
          claim: 0,
          ends: 1,
          error: Option.some("run failed"),
          refused: false,
          ranOut: Option.none(),
          attempts: 0,
          summary: "",
          findings: [],
          asked: [],
          answers: new Map(),
          answeredBy: Option.none(),
          note: "",
          questions: [],
          waitedSecs: Option.none(),
          createdAt: new Date(T0).toISOString(),
          updatedAt: new Date(T0).toISOString(),
        };
        const mainSends = sending({
          ...deps,
          store: { ...store, review: () => Effect.succeed(Option.some(asMain)) },
        });
        const first = yield* sendDue(legacy, mainSends)(T0 + POST_OWED_MS - 10_000);
        expect(first[0]).toMatchObject({ kind: "limited", by });
        expect(yield* sql`SELECT post_due, post_tried_at FROM reviews WHERE id = ${r.id}`).toEqual([
          { post_due: 1, post_tried_at: null },
        ]);

        yield* Store.Migrations.migrate;
        limited = false;
        const next = yield* sendDue(postPass(store, repo), sends)(T0 + POST_OWED_MS + 1);
        expect(next).toEqual([{ kind: "posted", review: r.id, skipped: [] }]);
        expect(posted).toBe(1);
      }).pipe(Effect.provide(stores)),
    );
});
