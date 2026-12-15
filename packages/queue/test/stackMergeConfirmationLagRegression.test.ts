import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

describe("a merged stack whose lower PR read lags behind its publish", () => {
  for (const pending of [false, true]) {
    it.effect(`eventually finalizes every merged layer (pending=${pending})`, () => {
      const run = Run.new(
        new Fake((s) => {
          s.addStack(10, [1, 2], [1, 2]);
          if (pending) s.mergePending = 1;
        }),
      );
      run.onCall = (_, name) =>
        Effect.sync(() => {
          if (name !== (pending ? "mergeStatus" : "merge")) return;
          // GraphQL still shows the lower layer's pre-publish head, while the
          // branch and the REST merge confirmation already show its new head.
          run.gh.state.stale.set(1, ["pr-1-v0", 1]);
        });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tick();
          expect(run.merged()).toEqual([1, 2]);
          // The stale read has caught up; allow later ticks to finish cleanup.
          for (let i = 0; i < 3; i++) {
            yield* TestClock.adjust(60_000);
            yield* run.tick();
          }
          expect(run.labels(1)).not.toContain(TRIGGER);
          const exits = (yield* run.exits()).map(([n, outcome]) => [n, outcome] as const);
          expect(exits.sort(([a], [b]) => a - b)).toEqual([
            [1, "merged"],
            [2, "merged"],
          ]);
          expect(run.commentsOn(1).at(-1)).toMatch(/^Merged as /);
          // Each exit, the one a later tick settled too, ends its PR's enqueue.
          const sql = yield* SqlClient.SqlClient;
          const named = yield* sql<{ pr: number; named: number }>`SELECT x.pr, count(e.seq) AS named
            FROM exits x LEFT JOIN events e
              ON e.seq = x.joined_seq AND e.pr = x.pr AND e.kind = 'enqueued'
            GROUP BY x.seq ORDER BY x.pr`;
          expect(named.map((r) => [r.pr, r.named])).toEqual([
            [1, 1],
            [2, 1],
          ]);
        }),
        run.layer,
      );
    });
  }
});
