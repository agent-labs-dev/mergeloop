import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Fake } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("F9-545-4: a stack layer confirmed notMerged ends its stack enqueue", () => {
  it.effect("recordsAnExitWhenALayerWasNotMergedWithItsStack", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1), pr(2)]);
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* Queue;
        let unstacked = false;
        run.onCall = (_, name, args) =>
          Effect.sync(() => {
            if (!unstacked && name === "merge" && args[1] === 2) {
              unstacked = true;
              run.gh.state.stacks.set(pr(10), [pr(2)]);
              run.gh.state.pr(pr(1)).stack = Option.none();
              run.gh.state.pr(pr(1)).state = "CLOSED";
              run.gh.state.pr(pr(1)).labels = [];
            }
          });
        yield* q.wake;
        yield* run.quiet(200);
        const exits1 = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) =>
            sql<{
              outcome: string;
              joined_seq: number | null;
            }>`SELECT outcome, joined_seq FROM exits WHERE pr = 1 ORDER BY seq`,
        );
        expect(exits1).toHaveLength(1);
        expect(Option.isNone(yield* (yield* RepoStore).openEnqueue(pr(1)))).toBe(true);
      }),
      run.layer,
    );
  });
});
