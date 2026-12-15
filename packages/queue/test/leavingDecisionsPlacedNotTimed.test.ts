import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("F9-545-5: decided and delivered use fresh timestamps", () => {
  it.effect("partA_labelAddedDuringReadDoesNotRetireOwnEjection", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
        s.pr(pr(2)).isCrossRepository = true;
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        let advanced = false;
        run.onCall = (_, name) =>
          Effect.gen(function* () {
            if (!advanced && name === "configFile") {
              advanced = true;
              yield* TestClock.adjust(Duration.seconds(1));
              const at = yield* Effect.clockWith((c) => c.currentTimeMillis);
              for (const n of [pr(1), pr(2)]) {
                run.gh.state.pr(n).labelEvents = [{ kind: "labeled", label: TRIGGER, at }];
              }
              yield* TestClock.adjust(Duration.seconds(1));
            }
          });
        yield* q.wake;
        yield* run.quiet(200);
        const exits1 = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ outcome: string }>`SELECT outcome FROM exits WHERE pr = 1 ORDER BY seq`,
        );
        expect(run.labels(pr(1))).toEqual([FAILED]);
        expect(exits1).toHaveLength(1);
      }),
      run.layer,
    );
  });

  it.effect("partB_earlierSlowOutboxWriteDoesNotMisattributeLaterLabelWrite", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addPr(pr(2));
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        const qs = yield* QueueStore;
        const store = yield* RepoStore;
        yield* TestClock.setTime(12_000);
        run.gh.state.pr(pr(1)).labels = [];
        run.gh.state.pr(pr(1)).labelEvents = [];
        yield* store.transaction(
          Effect.gen(function* () {
            yield* qs.enqueue(
              { pr: pr(2), op: { op: "comment", pr: pr(2), body: "slow" } },
              10_000,
            );
            yield* qs.enqueue(
              {
                pr: pr(1),
                op: { op: "label", pr: pr(1), change: "add", label: TRIGGER },
                label: { decided: 10_000, after: 0 },
              },
              10_000,
            );
            yield* qs.enqueue(
              {
                pr: pr(1),
                op: { op: "label", pr: pr(1), change: "remove", label: TRIGGER },
                label: { decided: 11_000, after: 0 },
              },
              11_000,
            );
            yield* qs.arm("outbox", 12_000);
          }),
        );
        run.onCall = (_, name) =>
          name === "stickyComment" ? TestClock.adjust(Duration.seconds(3)) : Effect.void;
        yield* q.step();
        expect(run.labels(pr(1))).toEqual([]);
      }),
      run.layer,
    );
  });
});
