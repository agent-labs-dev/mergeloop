import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { Fake } from "./support/FakeGitHub.ts";
import { Evicted, Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;
const stepSafe = (run: Run) =>
  Effect.gen(function* () {
    const q = yield* Queue;
    yield* run.results(q);
    const ex = yield* Effect.exit(q.step());
    if (
      Exit.isFailure(ex) &&
      Result.getOrUndefined(Cause.findDefect(ex.cause)) instanceof Evicted
    ) {
      run.evictions += 1;
    }
  });

describe("F9-545-2: DEQUEUE_CHUNK never re-adds a unit whose exit already committed", () => {
  it.effect("removesDroppedForkEvenWhenTenOtherPrsDequeueInTheSameSync", () => {
    const run = Run.new(
      new Fake((s) => {
        for (let i = 1; i <= 10; i++) s.addPr(pr(i));
        s.addForkPr(pr(11));
      }),
    );
    run.config = { ...run.config, webhooks: true };
    let hold = true;
    run.review = {
      hold: () => (hold ? Effect.succeedSome({ kind: "reviewing" } as const) : Effect.succeedNone),
    };
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        yield* run.labeled(pr(11), run.gh.state.head(pr(11)));
        yield* q.wake;
        yield* run.quiet(100);
        expect((yield* (yield* RepoStore).loadLane("main")).entries).toHaveLength(11);

        for (let i = 1; i <= 10; i++) run.gh.state.pr(pr(i)).labels = [];
        run.gh.state.push(pr(11), "pr-11-pushed");
        const nextPoll = Option.getOrThrow(yield* q.nextAlarm);
        yield* TestClock.setTime(nextPoll);
        yield* stepSafe(run); // single tick

        const laneAfterDrop = yield* (yield* RepoStore).loadLane("main");
        expect(laneAfterDrop.entries.map((e) => e.number)).not.toContain(11);

        hold = false;
        yield* run.quiet(200);
        const exits11 = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql<{
              outcome: string;
              joined_seq: number | null;
            }>`SELECT outcome, joined_seq FROM exits WHERE pr = 11 ORDER BY seq`,
        );
        expect(exits11).toHaveLength(1);
      }),
      run.layer,
    );
  });
});
