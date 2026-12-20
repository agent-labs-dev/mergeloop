import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import type { GitData, GitHub } from "@mergeloop/github";
import { FIRST, memoryJobLock, requesterIdOf, runKeyOf } from "@mergeloop/requester";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HEAD, PLACE, rebaseJob, TRUNK_SHA } from "../../../packages/requester/test/support.ts";
import { noReviewWorker, portOf, type RunnerNamespace } from "../src/SandboxPort.ts";

const stores = Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

describe("a stack's counted start when no runner holds its layer", () => {
  for (const failure of ["unanswered", "refused with a failed refund"] as const) {
    it.effect(`takes back the count on cancellation after ${failure}`, () =>
      Effect.gen(function* () {
        const store = yield* Store.QueueStore;
        const repo = yield* Store.RepoStore;
        const job = { ...rebaseJob(), stacked: true, private: false };
        const counts = new Set<string>();
        let refundFails = failure !== "unanswered";
        let starts = 0;
        const runners = {
          getByName: () => ({
            // The transport failed before the runner took anything. The caller cannot know
            // this from start's answer, but a subsequent status confirms it holds nothing.
            start: () => {
              starts++;
              return failure === "unanswered"
                ? Effect.fail(new Error("connection reset before the request arrived"))
                : Effect.succeed({ _tag: "Refused", reason: "AtCapacity" } as const);
            },
            status: () => Effect.succeed(undefined),
            cancel: () => Effect.void,
            ack: () => Effect.void,
            result: () => Effect.succeed({ _tag: "None" } as const),
          }),
        } as RunnerNamespace;
        const port = portOf({
          place: PLACE,
          repo: Option.getOrThrow(RepoName.parse("o/r")),
          runners,
          github: {
            branchSha: (_repo: unknown, branch: string) =>
              Effect.succeed(branch === "main" ? TRUNK_SHA : HEAD),
            behind: () => Effect.succeed(true),
            branchRules: () => Effect.succeed({ mergeMethods: ["squash", "merge", "rebase"] }),
          } as unknown as GitHub["Service"],
          gitData: {} as GitData["Service"],
          repoNodeId: Effect.succeed("R"),
          queueStore: store,
          projection: { apply: () => Effect.succeed({ written: 1, refused: [] }) } as never,
          hasKey: () => Effect.succeed(true),
          onPlan: () => Effect.succeed(false),
          runs: {
            counted: (key) => Effect.sync(() => void counts.add(key)),
            takenBack: (key) =>
              Effect.suspend(() => {
                if (refundFails) {
                  refundFails = false;
                  return Effect.fail(new Error("billing temporarily unavailable"));
                }
                return Effect.sync(() => void counts.delete(key));
              }),
          },
          events: () => Effect.void,
          finished: (id, result) => Effect.asVoid(store.finishJob(id, result, 1)),
          asked: (id, requesterId) => Effect.asVoid(store.markAsked(id, requesterId)),
          extended: (id, until) => Effect.asVoid(store.extendJob(id, until)),
          stackWritten: (id, version, next) =>
            repo.transaction(store.writeStackRecord(id, version, next)),
          reviews: noReviewWorker,
          lock: memoryJobLock(),
        });
        yield* store.addJob({
          id: job.id,
          trunk: job.trunk,
          pr: job.number,
          spec: job,
          startedAt: 0,
          deadline: 9,
        });
        const error = yield* Effect.flip(port.sandbox.start(job));
        expect(error._tag).toBe(failure === "unanswered" ? "SandboxNotYet" : "SandboxError");
        expect(starts).toBe(1);
        expect([...counts]).toEqual([runKeyOf(job.id, requesterIdOf(job.id, FIRST, 1))]);

        // The queue closes the row before it issues the cancel, e.g. on unlabelling.
        yield* store.finishJob(
          job.id,
          { kind: "error", reason: "cancelled", agentUnavailable: null },
          1,
        );
        yield* port.sandbox.cancel(job.id);
        expect(yield* store.unsettledStacks).toEqual([]);
        // No layer ever ran, and status is available again: it must consume no fair-use job.
        expect([...counts]).toEqual([]);
      }).pipe(Effect.provide(stores)),
    );
  }
});
