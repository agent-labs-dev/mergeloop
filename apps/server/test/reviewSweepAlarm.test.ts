// The stack sweep's commit beside the review's arming, as the object's alarm runs both
// (`RepoQueue.ts`): reviews on, a stack's run owing a sweep, the review's wake and the sweep each
// scripted. A time armed while the alarm runs, by an author's retry or a run's delivery, survives
// the sweep's commit, before or after it, passed or not; an arming while the sweep itself runs too;
// the sweep held by GitHub's kept limit holds the review's time with it; the sweep's own retry
// never pushes a standing alarm later.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoName } from "@mergeloop/core";
import type { GitData, GitHub } from "@mergeloop/github";
import type { StackRecord, Swept } from "@mergeloop/requester";
import { SWEEP_FIRST_MS } from "@mergeloop/requester";
import { keptOf, LEASE_MS, RETRY_AFTER_MS, type reviewDeliveriesOf } from "@mergeloop/review";
import * as Store from "@mergeloop/store";
import { SecretRows } from "@mergeloop/vault";
import { Projection, Workspaces } from "@mergeloop/workspace";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import { begun } from "../../../packages/requester/src/stackMachine.ts";
import { HEAD, rebaseJob, TRUNK_SHA } from "../../../packages/requester/test/support.ts";
import { ALARM_FLOOR_MS, RETRY_FIRST_MS } from "../src/Hosted.ts";
import type { AppNow } from "../src/QueueEnv.ts";
import { SWEEP_FAILING } from "../src/StackSweep.ts";

const fixture = vi.hoisted(() => ({
  construct: undefined as unknown,
  store: undefined as unknown,
  sql: undefined as unknown,
  alarm: null as number | null,
  sets: [] as Array<number>,
  /** What the review's wake does as the alarm runs it, where set; else it finds nothing. */
  wake: undefined as unknown,
  /** In place of the adapter's sweep of a run. */
  sweepDue: undefined as ((id: string, now: number) => Effect.Effect<unknown, unknown>) | undefined,
  /** Where set, reading the runs not settled dies. */
  unsettledDies: false,
  /** The store a review's delivery is taken through, as the last port was built. */
  deliveries: undefined as unknown,
}));

vi.mock("@alchemy.run/cloudflare", async (original) => {
  const actual = await original<typeof import("@alchemy.run/cloudflare")>();
  const Layer = await import("effect/Layer");
  return {
    ...actual,
    DurableObject: () => (_name: string, construct: unknown) => {
      fixture.construct = construct;
      return class {};
    },
    D1: {
      ...actual.D1,
      QueryDatabase: () => Effect.succeed({}),
      QueryDatabaseBinding: Layer.empty,
    },
  };
});
vi.mock("../src/Runners.ts", async (original) => ({
  ...(await original<typeof import("../src/Runners.ts")>()),
  runnersUnlessDev: Effect.sync(() =>
    Option.some({
      getByName: () => ({
        status: () => Effect.succeed(undefined),
        cancel: () => Effect.void,
        start: () => Effect.succeed({ _tag: "Accepted", acceptedAt: 0 }),
        ack: () => Effect.void,
        result: () => Effect.succeed({ _tag: "Gone" }),
      }),
    }),
  ),
}));
vi.mock("../src/SandboxPort.ts", async (original) => {
  const actual = await original<typeof import("../src/SandboxPort.ts")>();
  return {
    ...actual,
    portOf: (deps: Parameters<typeof actual.portOf>[0]) => {
      const port = actual.portOf(deps);
      const sweepDue = (id: string, now: number) =>
        fixture.sweepDue === undefined
          ? port.adapter.sweepDue(id, now)
          : (fixture.sweepDue(id, now) as Effect.Effect<Swept, unknown>);
      return { ...port, adapter: { ...port.adapter, sweepDue } };
    },
  };
});
vi.mock("@alchemy.run/cloudflare/D1/SQL", () => ({ D1: () => Effect.sync(() => fixture.sql) }));
vi.mock("../src/QueueStore.ts", async (original) => ({
  ...(await original<typeof import("../src/QueueStore.ts")>()),
  buildStore: () => Effect.sync(() => fixture.store),
}));
vi.mock("../src/Services.ts", () => ({
  storesOn: () =>
    Layer.mergeAll(
      Layer.succeed(SecretRows, {} as never),
      Layer.succeed(Projection, {} as never),
      Layer.succeed(Workspaces, {
        liveRepo: () =>
          Effect.succeed(
            Option.some({
              repo: Option.getOrThrow(RepoName.parse("o/r")),
              repoId: 42,
              installationId: 7,
              enabled: Option.some(true),
              hasConfig: true,
              suspended: false,
            }),
          ),
      } as unknown as Workspaces["Service"]),
    ),
}));
vi.mock("../src/QueueEnv.ts", async (original) => {
  const actual = await original<typeof import("../src/QueueEnv.ts")>();
  const Effect = await import("effect/Effect");
  return {
    ...actual,
    readApp: Effect.sync(
      () =>
        ({
          creds: { id: 1, pem: Redacted.make("a private key") },
          webhookSecret: true,
        }) as unknown as AppNow,
    ),
    appClients: () =>
      Effect.sync(() => ({
        github: {
          branchSha: (_: unknown, branch: string) =>
            Effect.succeed(branch === "main" ? TRUNK_SHA : HEAD),
        } as unknown as GitHub["Service"],
        gitData: {} as unknown as GitData["Service"],
        nodeIdOf: () => Effect.succeed("R"),
      })),
    onPlanOf: () => () => Effect.succeed(false),
    // No step of the queue's runs: what the alarm commits is its own, then the review's and the
    // sweep's.
    queueEnv: () => actual.doorEnv,
    runCountsOf: () => ({ counted: () => Effect.void, takenBack: () => Effect.void }),
  };
});
vi.mock("@mergeloop/review", async (original) => {
  const actual = await original<typeof import("@mergeloop/review")>();
  return {
    ...actual,
    reviewDeliveriesOf: (...args: Parameters<typeof actual.reviewDeliveriesOf>) => {
      const made = actual.reviewDeliveriesOf(...args);
      fixture.deliveries = made;
      return made;
    },
  };
});
vi.mock("../src/LiveReviewWake.ts", async (original) => {
  const actual = await original<typeof import("../src/LiveReviewWake.ts")>();
  return {
    ...actual,
    liveReviewWake: () => () =>
      (fixture.wake as Effect.Effect<unknown> | undefined) ??
      Effect.succeed({ next: Option.none(), limitedUntil: Option.none() }),
  };
});

import "../src/RepoQueue.ts";

type Obj = {
  readonly alarm: () => Effect.Effect<void>;
  readonly notice: (text: string) => Effect.Effect<string, unknown>;
  readonly retryForAuthor: (
    repoId: number,
    pr: number,
    head: string,
    trunk: string,
    max: number,
  ) => Effect.Effect<boolean, unknown>;
};

const NOW = 1_000_000;
const NOTHING = { next: Option.none(), limitedUntil: Option.none() };
const JOB = { ...rebaseJob(), stacked: true, private: false };
const ID = JOB.id;

/** The object, reviews on, over a fresh store with a stack's run owing a sweep, at `NOW`. */
const objectWith = <A>(
  use: (
    obj: Obj,
    stores: Context.Context<Store.RepoStore | Store.ReviewStore | Store.QueueStore>,
  ) => Effect.Effect<A, unknown>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const built = yield* Layer.build(
        Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
          Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
        ),
      );
      const queueStore = Context.get(built, Store.QueueStore);
      const context = Context.add(built, Store.QueueStore, {
        ...queueStore,
        unsettledStacks: Effect.suspend(() =>
          fixture.unsettledDies
            ? Effect.die(new Error("the read died"))
            : queueStore.unsettledStacks,
        ),
      });
      const store = Context.get(context, Store.RepoStore);
      yield* store.setMeta("door.repo_id", "42");
      // A stack's run, its job closed, owing a stop: due its sweep now.
      yield* queueStore.addJob({
        id: ID,
        trunk: "main",
        pr: 1,
        spec: JOB,
        startedAt: 0,
        deadline: 9e12,
      });
      yield* queueStore.finishJob(
        ID,
        { kind: "error", reason: "cancelled", agentUnavailable: null },
        1,
      );
      const record: StackRecord = {
        ...begun([1], [HEAD], TRUNK_SHA, false),
        phase: "cancelled",
        stop: { layer: 1, variant: "first" },
        swept: { count: 0, at: NOW - SWEEP_FIRST_MS },
        version: 1,
      } as unknown as StackRecord;
      yield* store.transaction(
        queueStore.writeStackRecord(ID, 0, { version: 1, settled: false, record }),
      );
      Object.assign(fixture, {
        alarm: null,
        sets: [],
        wake: undefined,
        sweepDue: undefined,
        unsettledDies: false,
        deliveries: undefined,
        sql: Context.get(context, SqlClient.SqlClient),
        store: {
          context,
          store,
          alarms: {
            get: Effect.sync(() => fixture.alarm),
            set: (at: number) =>
              Effect.sync(() => {
                fixture.alarm = at;
                fixture.sets.push(at);
              }),
          },
        },
      });
      const initialize = fixture.construct as Effect.Effect<Effect.Effect<Obj>>;
      const outer = yield* initialize.pipe(
        Effect.provideService(Cloudflare.DurableObjectState, {} as never),
      );
      const obj = yield* outer.pipe(Effect.provideService(RuntimeContext, {} as never));
      return yield* use(obj, context);
    }),
  ).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            MERGELOOP_QUEUE: "true",
            MERGELOOP_PUBLIC_URL: "https://mergeloop.example.com",
            MERGELOOP_SECRET_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
            MERGELOOP_SANDBOX: "true",
            MERGELOOP_REVIEW: "true",
          },
        }),
      ),
    ),
  );

/** A review of PR 7 ended failed: its author may retry it. */
const failedReview = (store: Store.ReviewStore["Service"]) =>
  Effect.gen(function* () {
    yield* store.startReview(7 as PrNumber, HEAD, "main", Option.none(), Option.none(), 0);
    const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, 1));
    yield* store.finishReview(
      c.id,
      c.claim,
      {
        status: "failed",
        error: Option.some("the run failed"),
        refused: false,
        ranOut: Option.none(),
        summary: "",
        findings: [],
        asked: [],
      },
      2,
    );
    yield* store.postDone(c.id, 1, 3);
  });

/** A review of PR 8 running since before `NOW`, its attempt awaited; its delivery, as `ended`. */
const awaiting = (obj: Obj, store: Store.ReviewStore["Service"]) =>
  Effect.gen(function* () {
    yield* Effect.ignore(obj.notice("{}"));
    const r = yield* store.startReview(
      8 as PrNumber,
      HEAD,
      "main",
      Option.none(),
      Option.none(),
      0,
    );
    const c = Option.getOrThrow(yield* store.claimReview(LEASE_MS, NOW - 10));
    yield* store.attemptAwaited({ review: r.id, kind: "review", attempt: c.claim }, NOW - 5);
    const deliveries = fixture.deliveries as ReturnType<typeof reviewDeliveriesOf>;
    return (ended: "reviewed" | "failed") => {
      const d =
        ended === "reviewed"
          ? ({ kind: "reviewed", output: { summary: "ok", findings: [] } } as const)
          : ({ kind: "failed", why: "the runner restarted" } as const);
      return deliveries.reviewed(
        { review: r.id, attempt: c.claim },
        d,
        HEAD,
        keptOf(d, "main", null, []),
      );
    };
  });

/** The sweep of the run, answering its next time `at` as the clock then reads, after `first`. */
const sweepWants = (
  at: (now: number) => number,
  first: Effect.Effect<unknown, unknown> = Effect.void,
) => {
  fixture.sweepDue = () =>
    Effect.gen(function* () {
      yield* first;
      return { next: at(yield* Clock.currentTimeMillis), ran: true } satisfies Swept;
    });
};

/** The alarm, firing at its own time `NOW`, as the platform reports it while it runs. */
const fired = (obj: Obj) =>
  Effect.gen(function* () {
    fixture.alarm = NOW;
    fixture.sets = [];
    yield* obj.alarm();
  });

describe("a review wake that gave a post up", () => {
  it.effect("asks the queue's tick at once: its wakeup now, the alarm the floor on", () =>
    objectWith((obj, stores) =>
      Effect.gen(function* () {
        fixture.wake = Effect.succeed({ ...NOTHING, tick: true });
        sweepWants((now) => now + 120_000);
        yield* fired(obj);
        expect(fixture.alarm).toBe(NOW + ALARM_FLOOR_MS);
        const wakeups = yield* Context.get(stores, Store.QueueStore).wakeups;
        expect(wakeups).toContainEqual({ key: "wake", at: NOW });
      }),
    ),
  );

  it.effect("never before GitHub's limit it met, kept for the queue", () =>
    objectWith((obj, stores) =>
      Effect.gen(function* () {
        fixture.wake = Effect.succeed({
          next: Option.none(),
          limitedUntil: Option.some(NOW + 600_000),
          tick: true,
        });
        sweepWants((now) => now + 1_200_000);
        yield* fired(obj);
        const kept = yield* Context.get(stores, Store.RepoStore).meta("rate_limit_until");
        expect(Number(Option.getOrThrow(kept))).toBeGreaterThan(NOW + ALARM_FLOOR_MS);
        expect(fixture.alarm).toBe(Number(Option.getOrThrow(kept)));
      }),
    ),
  );
});

describe("a time armed while the alarm runs, and the stack sweep's commit after it", () => {
  it.effect(
    "an author's retry as the review wakes, the sweep not due: kept, the sweep's later time not set",
    () =>
      objectWith((obj, stores) =>
        Effect.gen(function* () {
          yield* failedReview(Context.get(stores, Store.ReviewStore));
          sweepWants((now) => now + 120_000);
          yield* fired(obj);
          expect(fixture.alarm).toBe(NOW + 120_000);
          // Ten seconds on: the sweep's kept time is ahead, and the retry arms the floor.
          fixture.wake = Effect.as(obj.retryForAuthor(42, 7, HEAD, "main", 5), NOTHING);
          yield* TestClock.adjust(10_000);
          yield* obj.alarm();
          expect(fixture.alarm).toBe(NOW + 10_000 + ALARM_FLOOR_MS);
        }),
      ),
  );

  it.effect("an author's retry as the review wakes: kept where the sweep wants later", () =>
    objectWith((obj, stores) =>
      Effect.gen(function* () {
        yield* failedReview(Context.get(stores, Store.ReviewStore));
        fixture.wake = Effect.as(obj.retryForAuthor(42, 7, HEAD, "main", 5), NOTHING);
        sweepWants((now) => now + 120_000);
        yield* fired(obj);
        expect(fixture.alarm).toBe(NOW + ALARM_FLOOR_MS);
      }),
    ),
  );

  it.effect(
    "an author's retry as the review wakes, passed before the sweep commits: kept, set while the alarm ran",
    () =>
      objectWith((obj, stores) =>
        Effect.gen(function* () {
          yield* failedReview(Context.get(stores, Store.ReviewStore));
          fixture.wake = Effect.as(obj.retryForAuthor(42, 7, HEAD, "main", 5), NOTHING);
          sweepWants((now) => now + 60_000, TestClock.adjust(5_000));
          yield* fired(obj);
          expect(fixture.alarm).toBe(NOW + ALARM_FLOOR_MS);
        }),
      ),
  );

  it.effect(
    "a run's delivery put back to retry as the review wakes: the sweep's earlier time brings it in; its later leaves it",
    () =>
      Effect.gen(function* () {
        for (const [wants, armed] of [
          [5_000, NOW + 5_000],
          [120_000, NOW + RETRY_AFTER_MS],
        ] as const)
          yield* objectWith((obj, stores) =>
            Effect.gen(function* () {
              const deliver = yield* awaiting(obj, Context.get(stores, Store.ReviewStore));
              fixture.wake = Effect.as(deliver("failed"), NOTHING);
              sweepWants((now) => now + wants);
              yield* fired(obj);
              expect(fixture.alarm, `${wants}`).toBe(armed);
            }),
          );
      }),
  );

  it.effect(
    "a run's delivery made due as the review wakes, passed before the sweep commits: kept",
    () =>
      objectWith((obj, stores) =>
        Effect.gen(function* () {
          const deliver = yield* awaiting(obj, Context.get(stores, Store.ReviewStore));
          fixture.wake = Effect.as(deliver("reviewed"), NOTHING);
          sweepWants((now) => now + 60_000, TestClock.adjust(5_000));
          yield* fired(obj);
          expect(fixture.alarm).toBe(NOW + ALARM_FLOOR_MS);
        }),
      ),
  );

  it.effect(
    "an author's retry while a sweep that keeps failing runs: kept over its backed-off retry",
    () =>
      objectWith((obj, stores) =>
        Effect.gen(function* () {
          const repo = Context.get(stores, Store.RepoStore);
          // Failed five in a row before: this one, failing too, waits half an hour.
          yield* repo.setMeta(SWEEP_FAILING, JSON.stringify({ since: NOW - 1, count: 5 }));
          yield* failedReview(Context.get(stores, Store.ReviewStore));
          fixture.sweepDue = () =>
            Effect.andThen(
              obj.retryForAuthor(42, 7, HEAD, "main", 5),
              Effect.fail(new Error("the runner's store is busy")),
            );
          yield* fired(obj);
          expect(fixture.alarm).toBe(NOW + ALARM_FLOOR_MS);
          const row = yield* repo.meta(SWEEP_FAILING);
          expect(JSON.parse(Option.getOrThrow(row))).toEqual({ since: NOW - 1, count: 6 });
        }),
      ),
  );

  it.effect("an author's retry while the sweep itself runs: kept over the sweep's later time", () =>
    objectWith((obj, stores) =>
      Effect.gen(function* () {
        yield* failedReview(Context.get(stores, Store.ReviewStore));
        sweepWants((now) => now + 120_000, obj.retryForAuthor(42, 7, HEAD, "main", 5));
        yield* fired(obj);
        expect(fixture.alarm).toBe(NOW + ALARM_FLOOR_MS);
      }),
    ),
  );

  it.effect(
    "the sweep held by GitHub's kept limit, a retry armed as the review wakes: no alarm before the limit",
    () =>
      objectWith((obj, stores) =>
        Effect.gen(function* () {
          const limit = NOW + 600_000;
          yield* Context.get(stores, Store.RepoStore).setMeta("rate_limit_until", String(limit));
          yield* failedReview(Context.get(stores, Store.ReviewStore));
          fixture.wake = Effect.as(obj.retryForAuthor(42, 7, HEAD, "main", 5), NOTHING);
          let swept = false;
          sweepWants(
            (now) => now + 1_000,
            Effect.sync(() => {
              swept = true;
            }),
          );
          yield* fired(obj);
          expect(swept).toBe(false);
          expect(fixture.alarm).toBe(limit);
        }),
      ),
  );

  it.effect(
    "the sweep failing, its retry a minute on: a retry armed as the review wakes is not pushed later",
    () =>
      objectWith((obj, stores) =>
        Effect.gen(function* () {
          yield* failedReview(Context.get(stores, Store.ReviewStore));
          fixture.wake = Effect.as(obj.retryForAuthor(42, 7, HEAD, "main", 5), NOTHING);
          fixture.unsettledDies = true;
          yield* fired(obj);
          expect(fixture.alarm).toBe(NOW + ALARM_FLOOR_MS);
          // Without the retry, the sweep's own retry a minute on.
          expect(RETRY_FIRST_MS).toBeGreaterThan(ALARM_FLOOR_MS);
        }),
      ),
  );

  it.effect("with nothing armed while it ran, the sweep's own time stands", () =>
    objectWith((obj) =>
      Effect.gen(function* () {
        sweepWants((now) => now + 120_000);
        yield* fired(obj);
        expect(fixture.alarm).toBe(NOW + 120_000);
      }),
    ),
  );
});
