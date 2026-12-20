import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import type { GitData, GitHub } from "@mergeloop/github";
import { BillingUnavailable } from "@mergeloop/queue";
import {
  FIRST,
  memoryJobLock,
  requesterIdOf,
  runKeyOf,
  type StackRecord,
  SWITCHED_OFF,
} from "@mergeloop/requester";
import * as Store from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HEAD, PLACE, rebaseJob, TRUNK_SHA } from "../../../packages/requester/test/support.ts";
import { noReviewWorker, portOf, type RunnerNamespace } from "../src/SandboxPort.ts";

const stores = Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

interface Billing {
  readonly counts: Set<string>;
  countFails: boolean;
  refundFails: boolean;
}

/** The port over `start`'s answer and a billing that counts in `b`, the private taking nothing back. */
const portWith = (
  store: Store.QueueStore["Service"],
  repo: Store.RepoStore["Service"],
  b: Billing,
  start: () => Effect.Effect<unknown, unknown>,
  starts = true,
) =>
  portOf({
    place: PLACE,
    repo: Option.getOrThrow(RepoName.parse("o/r")),
    runners: {
      getByName: () => ({
        start,
        status: () => Effect.succeed(undefined),
        cancel: () => Effect.void,
        ack: () => Effect.void,
        result: () => Effect.succeed({ _tag: "None" } as const),
      }),
    } as unknown as RunnerNamespace,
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
      counted: (key) =>
        b.countFails
          ? Effect.fail(new BillingUnavailable({ reason: "billing temporarily unavailable" }))
          : Effect.sync(() => void b.counts.add(key)),
      takenBack: (key, isPrivate) =>
        Effect.suspend(() => {
          if (b.refundFails) {
            b.refundFails = false;
            return Effect.fail(new Error("billing temporarily unavailable"));
          }
          // As billing's gate does: a private repo's take-back takes nothing.
          return isPrivate ? Effect.void : Effect.sync(() => void b.counts.delete(key));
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
    starts,
  });

const job = { ...rebaseJob(), stacked: true, private: false };
const key = runKeyOf(job.id, requesterIdOf(job.id, FIRST, 1));

const added = (store: Store.QueueStore["Service"]) =>
  store.addJob({
    id: job.id,
    trunk: job.trunk,
    pr: job.number,
    spec: job,
    startedAt: 0,
    deadline: 9,
  });

const asksOf = (store: Store.QueueStore["Service"]) =>
  Effect.map(
    store.stackRecord(job.id),
    (r) => (Option.getOrUndefined(r) as StackRecord | undefined)?.asks,
  );

/** The queue closes the row before it issues the cancel, e.g. on unlabelling. */
const closedAndCancelled = (
  store: Store.QueueStore["Service"],
  port: ReturnType<typeof portWith>,
) =>
  Effect.andThen(
    store.finishJob(job.id, { kind: "error", reason: "cancelled", agentUnavailable: null }, 1),
    port.sandbox.cancel(job.id),
  );

// The transport failed before the runner took anything. The caller cannot know this from start's
// answer, but a later status confirms it holds nothing.
const unanswered = () => Effect.fail(new Error("connection reset before the request arrived"));

describe("a stack's counted start when no runner holds its layer", () => {
  for (const failure of ["unanswered", "refused with a failed refund"] as const) {
    it.effect(`takes back the count on cancellation after ${failure}`, () =>
      Effect.gen(function* () {
        const store = yield* Store.QueueStore;
        const repo = yield* Store.RepoStore;
        const b: Billing = {
          counts: new Set(),
          countFails: false,
          refundFails: failure !== "unanswered",
        };
        let starts = 0;
        const port = portWith(store, repo, b, () => {
          starts++;
          return failure === "unanswered"
            ? unanswered()
            : Effect.succeed({ _tag: "Refused", reason: "AtCapacity" } as const);
        });
        yield* added(store);
        const error = yield* Effect.flip(port.sandbox.start(job));
        expect(error._tag).toBe(failure === "unanswered" ? "SandboxNotYet" : "SandboxError");
        expect(starts).toBe(1);
        expect([...b.counts]).toEqual([key]);

        yield* closedAndCancelled(store, port);
        expect(yield* store.unsettledStacks).toEqual([]);
        // No layer ever ran, and status is available again: it must consume no fair-use job.
        expect([...b.counts]).toEqual([]);
      }).pipe(Effect.provide(stores)),
    );
  }

  it.effect(
    "ends an unanswered start's run on its replay with the switch off: its count taken back then",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.QueueStore;
        const repo = yield* Store.RepoStore;
        const b: Billing = { counts: new Set(), countFails: false, refundFails: false };
        yield* added(store);
        const port = portWith(store, repo, b, unanswered);
        expect((yield* Effect.flip(port.sandbox.start(job)))._tag).toBe("SandboxNotYet");
        expect([...b.counts]).toEqual([key]);
        // The queue asks again, the switch off: the layer is not asked again, and the run ends.
        yield* Effect.exit(portWith(store, repo, b, unanswered, false).sandbox.start(job));
        expect([[...b.counts], yield* asksOf(store), yield* store.unsettledStacks]).toEqual([
          [],
          [],
          [],
        ]);
        // Ended saying why, for the queue to tell its PR.
        const ended = Option.getOrUndefined(yield* store.stackRecord(job.id)) as StackRecord;
        expect(ended.outcome).toMatchObject({ kind: "failed", reason: SWITCHED_OFF });
      }).pipe(Effect.provide(stores)),
  );

  it.effect(
    "keeps an unanswered start's ask through a replay with billing down, and takes its count back on cancellation",
    () =>
      Effect.gen(function* () {
        const store = yield* Store.QueueStore;
        const repo = yield* Store.RepoStore;
        const b: Billing = { counts: new Set(), countFails: false, refundFails: false };
        const port = portWith(store, repo, b, unanswered);
        yield* added(store);
        expect((yield* Effect.flip(port.sandbox.start(job)))._tag).toBe("SandboxNotYet");
        expect([[...b.counts], yield* asksOf(store)]).toEqual([
          [key],
          [requesterIdOf(job.id, FIRST, 1)],
        ]);

        // The queue asks again; this time the count cannot be made.
        b.countFails = true;
        expect(yield* Effect.flip(port.sandbox.start(job))).toBeDefined();
        expect([[...b.counts], yield* asksOf(store)]).toEqual([
          [key],
          [requesterIdOf(job.id, FIRST, 1)],
        ]);

        b.countFails = false;
        yield* closedAndCancelled(store, port);
        expect([[...b.counts], yield* store.unsettledStacks]).toEqual([[], []]);
      }).pipe(Effect.provide(stores)),
  );
});
