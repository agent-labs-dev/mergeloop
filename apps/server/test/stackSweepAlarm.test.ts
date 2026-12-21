// The sweep of a repository's stack runs, as its object's alarm runs it (`RepoQueue.ts`,
// `StackSweep.ts`): over the object's own store, runners and GitHub's refs in memory. What a run
// left owing is settled at its due sweep; a run past its job still owing at the bound is given up,
// loudly and once; whatever the sweep does, the queue's outcome and alarm stand; an idle alarm
// reads one index and asks nothing; the alarm stays armed only while something is owed.

import { StatementSync } from "node:sqlite";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { Job, Lane, RepoName } from "@mergeloop/core";
import { type GitData, type GitHub, GitHubRateLimited } from "@mergeloop/github";
import {
  FIRST,
  requesterIdOf,
  restackRef,
  runKeyOf,
  type StackRecord,
  SWEEP_FIRST_MS,
  SWEEPS_MAX,
  type Swept,
} from "@mergeloop/requester";
import { JobRunner } from "@mergeloop/sandbox";
import * as Store from "@mergeloop/store";
import { SecretRows } from "@mergeloop/vault";
import { DoorMessage } from "@mergeloop/webhooks";
import { Projection, Workspaces } from "@mergeloop/workspace";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import { begun } from "../../../packages/requester/src/stackMachine.ts";
import { HEAD, rebaseJob, TRUNK_SHA } from "../../../packages/requester/test/support.ts";
import { ALARM_FLOOR_MS, FAILING_AFTER, FAILURES, RETRY_FIRST_MS } from "../src/Hosted.ts";
import type { AppNow } from "../src/QueueEnv.ts";
import { FAILING } from "../src/RepoQueue.ts";
import { ReviewWake } from "../src/ReviewAlarm.ts";
import {
  notDueBefore,
  retryWait,
  SWEEP_FAILING,
  SWEEP_NEXT,
  SWEEP_RUNS,
  SWEEP_WALL_MS,
} from "../src/StackSweep.ts";

const fixture = vi.hoisted(() => ({
  construct: undefined as unknown,
  store: undefined as unknown,
  sql: undefined as unknown,
  alarm: null as number | null,
  sets: [] as Array<number>,
  runners: undefined as unknown,
  /** What each runner says of its layer's job: running, none, or no answer at all. */
  held: "running" as "running" | "none" | "down",
  /** Whether a runner refuses a start for now, at capacity. */
  full: false,
  /** The digest of the request a runner took last: what its status says it holds. */
  digest: "d",
  /** Told once a run's sweep has begun, where a test waits for it. */
  began: undefined as (() => void) | undefined,
  /** Each call to a runner, and to GitHub, in order. */
  calls: [] as Array<string>,
  /** How many more deletes of a ref GitHub refuses. */
  refusing: 0,
  /** The `meta` rows whose read dies, by key. */
  dies: [] as Array<string>,
  /** The runs whose record the sweep finds gone, settled meanwhile. */
  gone: [] as Array<string>,
  /** The refs whose delete meets GitHub's rate limit, as `limit` makes it. */
  limitedRefs: [] as Array<string>,
  limit: undefined as (() => unknown) | undefined,
  /** The plan's counts: whether a take-back fails, and each made. */
  backDown: false,
  back: [] as Array<string>,
  /** In place of the adapter's sweep of a run, where given. */
  sweepDue: undefined as ((id: string, now: number) => Effect.Effect<unknown, unknown>) | undefined,
  /** Where set, reading the runs not settled dies. */
  unsettledDies: false,
  /** Reads of the workspace's live repository that answer before the next ones fail. */
  liveReads: Number.POSITIVE_INFINITY,
  /** Whether the reads past `liveReads` find no repository, rather than fail. */
  liveGone: false,
  /** Whether the sweep's count of failures cannot be read. */
  failingUnreadable: false,
  /** Each write of the sweep's count of failures, in order. */
  failingWrites: [] as Array<string>,
  /** Each write of the queue's own count of failures, in order. */
  queueFailingWrites: [] as Array<string>,
  /** Whether the queue's reads of the repo meet the queue's own defect, which comes each tick. */
  holds: false,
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
    fixture.runners === undefined ? Option.none() : Option.some(fixture.runners),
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
      const dueAt = (id: string, now: number) =>
        fixture.gone.includes(id) ? Effect.succeed(undefined) : port.adapter.dueAt(id, now);
      return { ...port, adapter: { ...port.adapter, sweepDue, dueAt } };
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
          Effect.suspend(() =>
            fixture.liveReads-- <= 0
              ? fixture.liveGone
                ? Effect.succeed(Option.none())
                : Effect.fail(new Error("the workspace's store is down"))
              : Effect.succeed(
                  Option.some({
                    repo: Option.getOrThrow(RepoName.parse("o/r")),
                    repoId: 42,
                    installationId: 7,
                    enabled: Option.some(true),
                    hasConfig: true,
                    suspended: false,
                  }),
                ),
          ),
      } as unknown as Workspaces["Service"]),
    ),
}));
vi.mock("../src/QueueEnv.ts", async (original) => {
  const actual = await original<typeof import("../src/QueueEnv.ts")>();
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const { GitHub: GitHubTag } = await import("@mergeloop/github");
  const { Loop } = await import("@mergeloop/queue");
  const call = (what: string) => Effect.sync(() => void fixture.calls.push(what));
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
            Effect.as(call(`branchSha ${branch}`), branch === "main" ? TRUNK_SHA : HEAD),
          behind: () => Effect.as(call("behind"), true),
          branchRules: () =>
            Effect.as(call("branchRules"), { mergeMethods: ["squash", "merge", "rebase"] }),
        } as unknown as GitHub["Service"],
        gitData: {
          createRef: (_: unknown, name: string) => call(`createRef ${name}`),
          deleteRef: (_: unknown, name: string) =>
            Effect.suspend(() => {
              fixture.calls.push(`deleteRef ${name}`);
              if (fixture.limitedRefs.includes(name) && fixture.limit !== undefined)
                return Effect.fail(fixture.limit());
              if (fixture.refusing <= 0) return Effect.void;
              fixture.refusing--;
              return Effect.fail(new Error("Repository rule violations found"));
            }),
        } as unknown as GitData["Service"],
        nodeIdOf: () => Effect.succeed("R"),
      })),
    onPlanOf: () => () => Effect.succeed(false),
    // No step of the queue's runs: what the alarm commits is its own, the sweep's after it. Where a
    // test says, the tick's first read meets the queue's own defect.
    queueEnv: () =>
      Layer.provideMerge(
        Layer.effect(
          GitHubTag,
          Effect.gen(function* () {
            const gh = yield* GitHubTag;
            return {
              ...gh,
              configFile: (repo: never) =>
                fixture.holds
                  ? Effect.fail(new Loop.QueueFailed({ reason: "what it holds is of two kinds" }))
                  : gh.configFile(repo),
            } as never;
          }),
        ),
        actual.doorEnv,
      ) as unknown as typeof actual.doorEnv,
    runCountsOf: () => ({
      counted: (run: string) => Effect.sync(() => void fixture.calls.push(`counted ${run}`)),
      takenBack: (run: string, _private: boolean, why: string) =>
        Effect.suspend(() =>
          fixture.backDown
            ? Effect.fail(new Error("the plan's store is down"))
            : Effect.sync(() => void fixture.back.push(`${run} ${why}`)),
        ),
    }),
  };
});

import "../src/RepoQueue.ts";

type Obj = {
  readonly alarm: () => Effect.Effect<void>;
  readonly deliver: (m: unknown) => Effect.Effect<unknown, unknown>;
  readonly read: (
    repoId: number,
    repo: string,
    prs: ReadonlyArray<number>,
  ) => Effect.Effect<{ readonly lanes: ReadonlyArray<{ readonly unavailable?: string | null }> }>;
};

const JOB = { ...rebaseJob(), stacked: true, private: false };
const ID = JOB.id;
const REF = restackRef(ID, 1);
const RID = requesterIdOf(ID, FIRST, 1);

/** A delivery of repository 42's with nothing in it for the queue. */
const QUIET = {
  delivery: "quiet",
  repoId: 42,
  repo: Option.getOrThrow(RepoName.parse("o/r")),
  installationId: 7,
  changes: [],
  pushed: Option.none(),
  labeled: Option.none(),
  forkLabeled: Option.none(),
  unlabeled: Option.none(),
  labelChanged: [],
} as unknown as DoorMessage;

const runnerOf = () => ({
  getByName: () => ({
    status: () =>
      Effect.suspend(() => {
        fixture.calls.push("status");
        if (fixture.held === "down") return Effect.fail(new Error("the runner is unreachable"));
        return Effect.succeed(
          fixture.held === "none"
            ? undefined
            : { attempt: 1, digest: fixture.digest, state: "Running:working" },
        );
      }),
    cancel: () => Effect.sync(() => void fixture.calls.push("cancel")),
    start: (input: unknown) =>
      Effect.gen(function* () {
        fixture.calls.push("start");
        if (fixture.full) return { _tag: "Refused", reason: "AtCapacity" } as const;
        fixture.digest = yield* JobRunner.digestOf(input as never);
        return { _tag: "Accepted" } as const;
      }),
    ack: () => Effect.void,
    result: () => Effect.succeed({ _tag: "Gone" } as const),
  }),
});

/** The object, over a fresh store `seeded` first, at 1 000 on the test's clock. */
const objectWith = <A>(
  o: { readonly sandbox?: string; readonly runners?: boolean; readonly queue?: string },
  seeded: (s: {
    readonly store: Store.QueueStore["Service"];
    readonly repo: Store.RepoStore["Service"];
  }) => Effect.Effect<void, unknown>,
  use: (obj: Obj) => Effect.Effect<A, unknown>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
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
      yield* Effect.orDie(seeded({ store: queueStore, repo: store }));
      Object.assign(fixture, {
        alarm: null,
        sets: [],
        calls: [],
        back: [],
        sql: Context.get(context, SqlClient.SqlClient),
        runners: o.runners === false ? undefined : runnerOf(),
        store: {
          context,
          store: {
            ...store,
            // The sweep's count of failures unreadable, where a test says so.
            meta: (key: string) =>
              Effect.suspend(() =>
                (fixture.failingUnreadable && key === SWEEP_FAILING) || fixture.dies.includes(key)
                  ? Effect.die(new Error("the row is unreadable"))
                  : store.meta(key),
              ),
            setMeta: (key: string, value: string) =>
              Effect.andThen(
                Effect.sync(() => {
                  if (key === SWEEP_FAILING) fixture.failingWrites.push(value);
                  if (key === FAILING) fixture.queueFailingWrites.push(value);
                }),
                store.setMeta(key, value),
              ),
          },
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
      return yield* use(yield* outer.pipe(Effect.provideService(RuntimeContext, {} as never)));
    }),
  ).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            MERGELOOP_QUEUE: o.queue ?? "true",
            MERGELOOP_PUBLIC_URL: "https://mergeloop.example.com",
            MERGELOOP_SECRET_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
            MERGELOOP_SANDBOX: o.sandbox ?? "true",
          },
        }),
      ),
    ),
  );

/** The stack's job, `open` or closed, and its run's record `as` given, in the object's store. */
const seed =
  (open: boolean, as: Partial<StackRecord>) =>
  (s: { readonly store: Store.QueueStore["Service"]; readonly repo: Store.RepoStore["Service"] }) =>
    Effect.gen(function* () {
      yield* s.store.addJob({
        id: ID,
        trunk: "main",
        pr: 1,
        spec: JOB,
        startedAt: 0,
        deadline: 9e12,
      });
      if (!open)
        yield* s.store.finishJob(
          ID,
          { kind: "error", reason: "cancelled", agentUnavailable: null },
          1,
        );
      const record = { ...begun([1], [HEAD], TRUNK_SHA, false), ...as, version: 1 };
      yield* s.repo.transaction(
        s.store.writeStackRecord(ID, 0, { version: 1, settled: false, record }),
      );
    });

const OVER = { phase: "cancelled" } as const;
const STOP = { ...OVER, stop: { layer: 1, variant: FIRST } } as const;
const REFS = { ...OVER, refs: { owed: [], gone: [REF] } } as const;
const COUNT = { ...OVER, asks: [RID] } as const;

const unsettled = Effect.suspend(
  () =>
    (fixture.store as { context: Context.Context<Store.QueueStore> }).context.pipe(
      Context.get(Store.QueueStore),
    ).unsettledStacks,
);

const record = Effect.suspend(() =>
  Effect.map(
    (fixture.store as { context: Context.Context<Store.QueueStore> }).context
      .pipe(Context.get(Store.QueueStore))
      .stackRecord(ID),
    (r) => Option.getOrUndefined(r) as StackRecord | undefined,
  ),
);

/** Each `meta` row, by key. */
const meta = Effect.suspend(() =>
  Effect.map(
    (fixture.sql as SqlClient.SqlClient).unsafe<{ key: string; value: string }>(
      "SELECT key, value FROM meta ORDER BY key",
    ),
    (rows) => Object.fromEntries(rows.map((r) => [r.key, r.value])),
  ),
);

/** The alarm, run at `at` on the test's clock. */
const alarmAt = (obj: Obj, at: number) => Effect.andThen(TestClock.setTime(at), obj.alarm());

const reset = () => {
  Object.assign(fixture, {
    held: "running",
    digest: "d",
    full: false,
    refusing: 0,
    backDown: false,
    sweepDue: undefined,
    unsettledDies: false,
    liveReads: Number.POSITIVE_INFINITY,
    liveGone: false,
    failingUnreadable: false,
    failingWrites: [],
    holds: false,
    queueFailingWrites: [],
    dies: [],
    gone: [],
    limitedRefs: [],
    limit: undefined,
  });
};

describe("the alarm's sweep of a stack's run", () => {
  const cases = [
    ["a stop the runner did not hear", seed(false, STOP), ["status", "cancel"]],
    ["a restack ref GitHub refused to delete", seed(false, REFS), [`deleteRef ${REF}`]],
    [
      "a layer the runner refused for now, its job open",
      seed(true, {}),
      [`counted ${runKeyOf(ID, RID)}`, "start"],
    ],
    ["a count owed back", seed(false, COUNT), ["status"]],
  ] as const;
  for (const [what, seeded, asked] of cases)
    it.effect(`settles ${what} at its due sweep, its alarm armed until then`, () =>
      Effect.gen(function* () {
        reset();
        fixture.held = what.startsWith("a count") ? "none" : "running";
        yield* objectWith({}, seeded, (obj) =>
          Effect.gen(function* () {
            // First seen: left to its own steps, the alarm armed for its sweep a minute on.
            yield* obj.alarm();
            expect(fixture.calls.filter((c) => !c.startsWith("branch"))).toEqual([]);
            expect(fixture.alarm).toBe(1_000 + SWEEP_FIRST_MS);
            const sweep = 1_000 + SWEEP_FIRST_MS;
            fixture.calls = [];
            if (what.startsWith("a stop")) {
              yield* alarmAt(obj, sweep);
              // Asked again; once the layer stopped, its next sweep settles it.
              expect(fixture.calls).toEqual(asked);
              fixture.held = "none";
              yield* alarmAt(obj, fixture.alarm ?? 0);
            } else yield* alarmAt(obj, sweep);
            if (!what.startsWith("a stop"))
              expect(fixture.calls).toEqual(expect.arrayContaining([...asked]));
            if (what.startsWith("a layer")) {
              // Asked, its run goes on: still owed while its job is open, its alarm armed.
              expect([(yield* record)?.inFlight?.asked, yield* unsettled]).toEqual([true, [ID]]);
              expect(fixture.alarm).toBe(sweep + 2 * SWEEP_FIRST_MS);
              return;
            }
            expect(yield* unsettled).toEqual([]);
            if (what.startsWith("a count"))
              expect(fixture.back).toEqual([`${runKeyOf(ID, RID)} not held`]);
            // Nothing owed: the next alarm finds nothing, and arms none.
            const sets = fixture.sets.length;
            fixture.calls = [];
            yield* alarmAt(obj, 10_000_000);
            expect([fixture.sets.length, fixture.calls]).toEqual([sets, []]);
          }),
        );
      }),
    );

  it.effect(
    "gives up a run past its job still owing at the bound: loudly, once, and arms no alarm for it",
    () =>
      Effect.gen(function* () {
        reset();
        fixture.refusing = 1_000_000;
        const logs: Array<string> = [];
        const logged = Logger.layer([
          Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
        ]);
        yield* objectWith(
          {},
          seed(false, { ...REFS, swept: { count: SWEEPS_MAX - 1, at: 0, closed: true } }),
          (obj) =>
            Effect.gen(function* () {
              yield* obj.alarm();
              fixture.sets = [];
              yield* alarmAt(obj, 10_000_000);
              const gaveUp = logs.filter((l) => l.includes("gave up"));
              expect(gaveUp).toHaveLength(1);
              expect(gaveUp[0]).toContain("level=ERROR");
              expect(gaveUp[0]).toContain("repoId=42");
              expect(gaveUp[0]).toContain(`run=${ID}`);
              expect(gaveUp[0]).toContain(`refs=${REF}`);
              expect([(yield* record)?.givenUp, yield* unsettled, fixture.sets]).toEqual([
                true,
                [],
                [],
              ]);
            }).pipe(Effect.provide(logged)),
        );
      }),
  );

  /**
   * The queue's alarm pending at 60 000, as a delivery under GitHub's limit set it, the limit since
   * lifted: the queue's commit keeps it, and the sweep runs.
   */
  const queueHeld = (obj: Obj) =>
    Effect.gen(function* () {
      const store = (fixture.store as { store: Store.RepoStore["Service"] }).store;
      yield* store.setMeta("rate_limit_until", "60000");
      yield* Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(QUIET)));
      yield* store.setMeta("rate_limit_until", "0");
      fixture.sets = [];
    });

  const outcomes = [
    ["fails", () => Effect.fail(new Error("the runner's store is busy"))],
    ["dies", () => Effect.die(new Error("a defect"))],
    ["is interrupted", () => Effect.interrupt],
    [
      "hangs",
      () =>
        Effect.andThen(
          Effect.sync(() => fixture.began?.()),
          Effect.never,
        ),
    ],
  ] as const;

  /** The alarm, run at `at`; a sweep that hangs waited for, then let run past its time. */
  const pastItsTime = (obj: Obj, at: number, hangs: boolean) =>
    Effect.gen(function* () {
      const began = yield* Deferred.make<void>();
      fixture.began = () => Deferred.doneUnsafe(began, Effect.void);
      const fiber = yield* Effect.forkChild(alarmAt(obj, at));
      if (hangs) {
        yield* Deferred.await(began);
        yield* TestClock.adjust(SWEEP_WALL_MS + 1);
      }
      yield* Fiber.join(fiber);
    });

  it.effect("leaves the queue's outcome and alarm as they are without it, however it ends", () =>
    Effect.gen(function* () {
      /** The queue's alarm and `meta` after one alarm, the run `seeded` as given. */
      const outcomeOf = (
        seeded: ReturnType<typeof seed> | (() => Effect.Effect<void>),
        hangs = false,
      ) =>
        objectWith({}, seeded, (obj) =>
          Effect.gen(function* () {
            yield* queueHeld(obj);
            yield* pastItsTime(obj, 1_000, hangs);
            const rows = yield* meta;
            return {
              at: fixture.alarm,
              sets: fixture.sets,
              failing: rows["queue.failing"] ?? null,
            };
          }),
        );
      reset();
      const without = yield* outcomeOf(() => Effect.void);
      // The queue's own alarm, sooner than any retry of the sweep's: the one to keep.
      expect(without.failing).toBeNull();
      expect(without.at ?? Number.MAX_SAFE_INTEGER).toBeLessThan(1_000 + RETRY_FIRST_MS);
      for (const [label, sweepDue] of outcomes) {
        reset();
        // Due at once: its sweep runs in this alarm.
        fixture.sweepDue = sweepDue;
        const r = yield* outcomeOf(
          seed(false, { ...STOP, swept: { count: 0, at: -SWEEP_FIRST_MS } }),
          label === "hangs",
        );
        expect([label, r]).toEqual([label, without]);
      }
      reset();
      fixture.unsettledDies = true;
      expect(yield* outcomeOf(seed(false, STOP))).toEqual(without);
    }),
  );

  for (const [label, sweepDue] of outcomes)
    it.effect(`a run whose sweep ${label} is due again a minute on`, () =>
      Effect.gen(function* () {
        reset();
        fixture.sweepDue = sweepDue;
        yield* objectWith(
          {},
          seed(false, { ...STOP, swept: { count: 0, at: -SWEEP_FIRST_MS } }),
          (obj) =>
            Effect.gen(function* () {
              yield* pastItsTime(obj, 1_000, label === "hangs");
              // A minute after the sweep ended: past its time, that is a minute past its time.
              const ended = 1_000 + (label === "hangs" ? SWEEP_WALL_MS : 0);
              expect(fixture.alarm).toBe(ended + RETRY_FIRST_MS);
              expect(fixture.alarm ?? 0).toBeGreaterThan(yield* Clock.currentTimeMillis);
            }),
        );
      }),
    );

  it.effect(
    "idle: one indexed read of the runs not settled, and nothing asked of GitHub or a runner",
    () =>
      Effect.gen(function* () {
        reset();
        const seen: Array<string> = [];
        const spies = (["all", "run", "get", "iterate"] as const).map((m) => {
          const original = StatementSync.prototype[m] as (...a: Array<unknown>) => unknown;
          return vi.spyOn(StatementSync.prototype, m).mockImplementation(function (
            this: StatementSync,
            ...args: Array<unknown>
          ) {
            seen.push(this.sourceSQL);
            return original.apply(this, args);
          } as never);
        });
        const statements = yield* objectWith(
          {},
          () => Effect.void,
          (obj) =>
            Effect.gen(function* () {
              seen.length = 0;
              yield* obj.alarm();
              return [...seen];
            }),
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              for (const s of spies) s.mockRestore();
            }),
          ),
        );
        expect(statements.filter((s) => s.includes("stack_records"))).toEqual([
          "SELECT id FROM stack_records WHERE settled = 0 ORDER BY id",
        ]);
        expect([fixture.calls, fixture.sets]).toEqual([[], []]);
        // The queue's own 19, as without the sweep, and that one read.
        expect(statements.length).toBe(20);
        expect(statements.at(-1)).toContain("stack_records");
      }),
  );

  it.effect("with the sandbox's switch off: stops a closed job's run, and ends an open one's", () =>
    Effect.gen(function* () {
      reset();
      // The open job's run asks no new layer: it ends there, nothing made or asked for it.
      for (const [seeded, expected] of [
        [seed(false, STOP), ["status", "cancel"]],
        [seed(true, {}), []],
      ] as const)
        yield* objectWith({ sandbox: "false" }, seeded, (obj) =>
          Effect.gen(function* () {
            yield* obj.alarm();
            fixture.calls = [];
            yield* alarmAt(obj, 1_000 + SWEEP_FIRST_MS);
            // An open job's layer is not asked: neither counted nor started.
            const asked = fixture.calls.filter(
              (c) => ["status", "cancel", "start"].includes(c) || c.startsWith("counted"),
            );
            expect(asked).toEqual(expected);
            expect(fixture.calls.filter((c) => c.startsWith("createRef"))).toEqual([]);
            expect((yield* record)?.phase).not.toBe("running");
          }),
        );
    }),
  );

  it.effect("sweeps nothing where the queue's alarm did not run: its switch off", () =>
    Effect.gen(function* () {
      reset();
      const due = { ...STOP, swept: { count: 0, at: -SWEEP_FIRST_MS } };
      yield* objectWith({ queue: "false" }, seed(false, due), (obj) =>
        Effect.gen(function* () {
          yield* obj.alarm();
          expect([fixture.calls, fixture.sets, (yield* record)?.swept]).toEqual([
            [],
            [],
            due.swept,
          ]);
        }),
      );
    }),
  );

  const DUE = { ...STOP, swept: { count: 0, at: -SWEEP_FIRST_MS } };

  it.effect("keeps the queue's alarm its commit kept, though the review ran past it", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith({}, seed(false, DUE), (obj) =>
        Effect.gen(function* () {
          // The queue's wake-up pending, as the delivery set it: its commit keeps it, setting none.
          yield* Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(QUIET)));
          const pending = fixture.alarm;
          fixture.sets = [];
          const began = yield* Deferred.make<void>();
          const slow = Effect.andThen(
            Deferred.succeed(began, undefined),
            Effect.as(Effect.sleep(70_000), { next: Option.none(), limitedUntil: Option.none() }),
          );
          const fiber = yield* Effect.forkChild(
            obj.alarm().pipe(Effect.provideService(ReviewWake, { wake: Option.some(() => slow) })),
          );
          yield* Deferred.await(began);
          yield* TestClock.adjust(70_000);
          yield* Fiber.join(fiber);
          expect(pending).not.toBeNull();
          expect(pending ?? 0).toBeLessThan(70_000);
          expect([fixture.alarm, fixture.sets]).toEqual([pending, []]);
          // The sweep ran all the same.
          expect(fixture.calls).toContain("status");
        }),
      );
    }),
  );

  it.effect("keeps a wake-up set while it ran, though the review ran past it", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith({}, seed(false, DUE), (obj) =>
        Effect.gen(function* () {
          const began = yield* Deferred.make<void>();
          // A delivery as the review wakes: its wake-up set while the alarm ran, soon.
          const slow = Effect.gen(function* () {
            yield* Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(QUIET)));
            yield* Deferred.succeed(began, undefined);
            yield* Effect.sleep(70_000);
            return { next: Option.none(), limitedUntil: Option.none() };
          });
          const fiber = yield* Effect.forkChild(
            obj.alarm().pipe(Effect.provideService(ReviewWake, { wake: Option.some(() => slow) })),
          );
          yield* Deferred.await(began);
          const set = fixture.alarm;
          yield* TestClock.adjust(70_000);
          yield* Fiber.join(fiber);
          expect(set ?? Number.MAX_SAFE_INTEGER).toBeLessThan(70_000);
          expect(fixture.alarm).toBe(set);
        }),
      );
    }),
  );

  it.effect("is held while GitHub's limit the queue keeps is ahead: nothing asked, no sooner", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith({}, seed(false, DUE), (obj) =>
        Effect.gen(function* () {
          const store = (fixture.store as { store: Store.RepoStore["Service"] }).store;
          yield* store.setMeta("rate_limit_until", "600000");
          yield* obj.alarm();
          expect([fixture.calls, (yield* record)?.swept]).toEqual([[], DUE.swept]);
          expect(fixture.alarm ?? 0).toBeGreaterThanOrEqual(600_000);
          // The limit lifts at its very time: the sweep runs then.
          yield* alarmAt(obj, 600_000);
          expect(fixture.calls).toContain("status");
        }),
      );
    }),
  );

  it.effect(
    "is held by the limit though the read of the runs owing fails: no retry before it",
    () =>
      Effect.gen(function* () {
        reset();
        yield* objectWith({}, seed(false, DUE), (obj) =>
          Effect.gen(function* () {
            const store = (fixture.store as { store: Store.RepoStore["Service"] }).store;
            yield* store.setMeta("rate_limit_until", "600000");
            fixture.unsettledDies = true;
            yield* obj.alarm();
            expect(fixture.calls).toEqual([]);
            expect(fixture.alarm ?? 0).toBeGreaterThanOrEqual(600_000);
          }),
        );
      }),
  );

  for (const [what, failing] of [
    [
      "the port's reads",
      () => {
        fixture.liveReads = 1;
      },
    ],
    [
      "the read of the runs owing",
      () => {
        fixture.unsettledDies = true;
      },
    ],
    [
      "the port's reads, finding no repository,",
      () => {
        fixture.liveReads = 1;
        fixture.liveGone = true;
      },
    ],
  ] as const)
    it.effect(`arms a retry a minute on where ${what} fail, nothing else arming one`, () =>
      Effect.gen(function* () {
        reset();
        yield* objectWith({}, seed(false, DUE), (obj) =>
          Effect.gen(function* () {
            failing();
            yield* alarmAt(obj, 7_000);
            expect([fixture.alarm, fixture.calls]).toEqual([7_000 + RETRY_FIRST_MS, []]);
            fixture.unsettledDies = false;
            expect(yield* unsettled).toEqual([ID]);
          }),
        );
      }),
    );

  it.effect(
    "backs off a sweep that keeps failing, says so as an error at the third, and forgets it once one runs",
    () =>
      Effect.gen(function* () {
        reset();
        const logs: Array<string> = [];
        const logged = Logger.layer([
          Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
        ]);
        yield* objectWith({}, seed(false, DUE), (obj) =>
          Effect.gen(function* () {
            fixture.unsettledDies = true;
            const waits: Array<number> = [];
            let at = 1_000;
            for (let i = 0; i < 4; i++) {
              yield* alarmAt(obj, at);
              waits.push((fixture.alarm ?? 0) - at);
              at = fixture.alarm ?? 0;
            }
            expect(waits).toEqual([1, 2, 4, 8].map((n) => n * RETRY_FIRST_MS));
            expect(JSON.parse((yield* meta)[SWEEP_FAILING] ?? "")).toEqual({
              since: 1_000,
              count: 4,
            });
            const said = logs.filter((l) => l.includes("stack sweep"));
            expect(said.map((l) => l.includes("level=ERROR"))).toEqual([false, false, true, true]);
            for (const line of said.slice(0, 2)) {
              expect(line).toContain("a repo's stack sweep failed");
              expect(line).not.toContain("keeps failing");
            }
            for (const line of said.slice(2)) expect(line).toContain("keeps failing");
            expect(said[2]).toContain("repoId=42");
            expect(said[2]).toContain("since=1000");
            expect(said[2]).toContain("count=3");
            expect(said[2]).toContain('detail="the read died"');
            // The read answers again: the sweep runs, and its count goes.
            fixture.unsettledDies = false;
            yield* alarmAt(obj, at);
            expect((yield* meta)[SWEEP_FAILING] ?? "").toBe("");
          }).pipe(Effect.provide(logged)),
        );
      }),
  );

  it.effect("counts a sweep a failure where one of its runs failed, though the pass ran", () =>
    Effect.gen(function* () {
      reset();
      fixture.sweepDue = () => Effect.fail(new Error("the runner's store is busy"));
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      yield* objectWith({}, seed(false, DUE), (obj) =>
        Effect.gen(function* () {
          // Each sweep of the run fails: the waits double, as for a read that fails.
          const waits: Array<number> = [];
          let at = 1_000;
          for (let i = 0; i < 3; i++) {
            yield* alarmAt(obj, at);
            waits.push((fixture.alarm ?? 0) - at);
            at = fixture.alarm ?? 0;
          }
          expect(waits).toEqual([1, 2, 4].map((n) => n * RETRY_FIRST_MS));
          expect(JSON.parse((yield* meta)[SWEEP_FAILING] ?? "")).toEqual({
            since: 1_000,
            count: 3,
          });
          // The error line says what failed in the pass.
          const line = logs.find((l) => l.includes("keeps failing")) ?? "";
          expect(line).toContain("1 failed");
          expect(line).toContain("the runner's store is busy");
        }).pipe(Effect.provide(logged)),
      );
    }),
  );

  it.effect("sweeps, and retries a minute on, though its count of failures cannot be read", () =>
    Effect.gen(function* () {
      reset();
      fixture.failingUnreadable = true;
      fixture.sweepDue = () => Effect.fail(new Error("the runner's store is busy"));
      yield* objectWith({}, seed(false, DUE), (obj) =>
        Effect.gen(function* () {
          yield* obj.alarm();
          expect(fixture.alarm).toBe(1_000 + RETRY_FIRST_MS);
        }),
      );
    }),
  );

  it.effect("writes no count of failures on a sweep that runs, with none before", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith({}, seed(false, DUE), (obj) =>
        Effect.gen(function* () {
          yield* obj.alarm();
          expect(fixture.calls).toContain("status");
          expect(fixture.failingWrites).toEqual([]);
        }),
      );
    }),
  );

  it.effect("repairs a count of failures that cannot be read as one, and counts on from it", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith({}, seed(false, DUE), (obj) =>
        Effect.gen(function* () {
          const store = (fixture.store as { store: Store.RepoStore["Service"] }).store;
          yield* store.setMeta(SWEEP_FAILING, "{}");
          fixture.unsettledDies = true;
          const waits: Array<number> = [];
          let at = 1_000;
          for (let i = 0; i < 2; i++) {
            yield* alarmAt(obj, at);
            waits.push((fixture.alarm ?? 0) - at);
            at = fixture.alarm ?? 0;
          }
          expect(waits).toEqual([RETRY_FIRST_MS, 2 * RETRY_FIRST_MS]);
          expect(JSON.parse((yield* meta)[SWEEP_FAILING] ?? "")).toEqual({
            since: 1_000,
            count: 2,
          });
        }),
      );
    }),
  );

  /** `n` runs owing, each due, their jobs closed, in the object's store. */
  const seedMany =
    (n: number) =>
    (s: {
      readonly store: Store.QueueStore["Service"];
      readonly repo: Store.RepoStore["Service"];
    }) =>
      Effect.forEach(
        Array.from({ length: n }, (_, i) => `R/main/${i + 1}/1/0`),
        (id) =>
          Effect.gen(function* () {
            yield* s.store.addJob({
              id,
              trunk: "main",
              pr: 1,
              spec: { ...JOB, id },
              startedAt: 0,
              deadline: 9e12,
            });
            yield* s.store.finishJob(
              id,
              { kind: "error", reason: "cancelled", agentUnavailable: null },
              1,
            );
            const record = { ...begun([1], [HEAD], TRUNK_SHA, false), ...DUE, version: 1 };
            yield* s.repo.transaction(
              s.store.writeStackRecord(id, 0, { version: 1, settled: false, record }),
            );
          }),
        { discard: true },
      );

  for (const [what, failing] of [
    ["all healthy, after earlier failures", false],
    ["one failing among them", true],
  ] as const)
    it.effect(`leaves the runs past its bound due a minute on, ${what}`, () =>
      Effect.gen(function* () {
        reset();
        fixture.sweepDue = (id) =>
          failing && id === "R/main/1/1/0"
            ? Effect.fail(new Error("the runner's store is busy"))
            : Effect.succeed({ next: undefined, ran: true });
        yield* objectWith({}, seedMany(SWEEP_RUNS + 6), (obj) =>
          Effect.gen(function* () {
            const store = (fixture.store as { store: Store.RepoStore["Service"] }).store;
            yield* store.setMeta(SWEEP_FAILING, JSON.stringify({ since: 1, count: 5 }));
            yield* obj.alarm();
            expect(fixture.alarm).toBe(1_000 + RETRY_FIRST_MS);
          }),
        );
      }),
    );

  it.effect("keeps its count of failures as it was while the limit holds it", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith({}, seed(false, DUE), (obj) =>
        Effect.gen(function* () {
          const store = (fixture.store as { store: Store.RepoStore["Service"] }).store;
          yield* store.setMeta(SWEEP_FAILING, JSON.stringify({ since: 1, count: 2 }));
          yield* store.setMeta("rate_limit_until", "600000");
          fixture.failingWrites = [];
          const logs: Array<string> = [];
          yield* obj
            .alarm()
            .pipe(
              Effect.provide(
                Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
              ),
            );
          expect(JSON.parse((yield* meta)[SWEEP_FAILING] ?? "")).toEqual({ since: 1, count: 2 });
          // Neither written again nor said to fail.
          expect(fixture.failingWrites).toEqual([]);
          expect(logs.filter((l) => l.includes("stack sweep"))).toEqual([]);
        }),
      );
    }),
  );

  it.effect("sweeps nothing where the runners are not bound", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith(
        { runners: false },
        seed(false, { ...STOP, swept: { count: 0, at: -SWEEP_FIRST_MS } }),
        (obj) =>
          Effect.gen(function* () {
            yield* obj.alarm();
            expect([fixture.calls, fixture.sets, (yield* record)?.swept]).toEqual([
              [],
              [],
              { count: 0, at: -SWEEP_FIRST_MS },
            ]);
          }),
      );
    }),
  );
});

describe("a repo whose queue holds what it cannot act on", () => {
  /** The failing row's count, 0 for none. */
  const counted = Effect.map(meta, (m) => (m[FAILING] ? JSON.parse(m[FAILING]).count : 0));
  /** The tick's alarms, from 1 000, each the next the object armed, until `n` ran. */
  const ticks = (obj: Obj, n: number) =>
    Effect.gen(function* () {
      let at = 1_000;
      for (let i = 0; i < n; i++) {
        yield* alarmAt(obj, at);
        at = fixture.alarm ?? 0;
      }
      return at;
    });
  const shown = (obj: Obj) =>
    Effect.map(obj.read(42, "o/r", []), (r) => r.lanes.map((l) => l.unavailable));
  const said = `its queue keeps failing, ${FAILING_AFTER} times since 1970-01-01T00:00:01.000Z: it holds something it cannot act on, which the log names`;
  /** The tick run again without the defect: the row cleared, the line gone. */
  const cleared = (obj: Obj, at: number) =>
    Effect.gen(function* () {
      fixture.holds = false;
      yield* alarmAt(obj, at);
      expect([yield* counted, yield* shown(obj)]).toEqual([0, []]);
    });

  /** The queue's store, as the object holds it. */
  const queueStore = Effect.sync(() =>
    Context.get(
      (fixture.store as { context: Context.Context<Store.QueueStore> }).context,
      Store.QueueStore,
    ),
  );
  /** A job's run on `main` whose sandbox job was never recorded: its own step meets the defect. */
  const brokenRun = (id: string) => ({
    kind: "job" as const,
    id: `R/main/1/${id}`,
    unit: {
      number: 1,
      base: "main",
      stacked: false,
      layers: [{ number: 1, head: HEAD, headRefName: "pr-1", isCrossRepository: false }],
    },
    enqueues: [[1, null]],
    settings: JOB.settings,
    snap: {
      trunkSha: TRUNK_SHA,
      defaultBranch: "main",
      mergeMethod: "squash",
      mergeMethods: ["squash"],
      private: false,
    },
    job: Schema.encodeSync(Job.Job)(Job.start(1 as never, 0)),
    heads: [HEAD],
    failing: 0,
    unreported: [],
    publishedAt: 0,
    maySkipRebase: true,
    asIs: false,
    agent: false,
    jobs: 0,
    fixesCounted: true,
    syncedAt: 0,
    waiting: { kind: "sandbox", id, started: false },
  });

  it.effect(
    "a lane's own step meeting it is its job's: ended as any failure, the repo's line never up",
    () =>
      Effect.gen(function* () {
        reset();
        const logs: Array<string> = [];
        const logged = Logger.layer([
          Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
        ]);
        yield* objectWith(
          {},
          (s) => Effect.andThen(s.repo.saveLane("main", Lane.emptyLane), Effect.void),
          (obj) =>
            Effect.gen(function* () {
              const q = yield* queueStore;
              for (const [i, at] of [1_000, 61_000, 121_000].entries()) {
                yield* q.saveRun("main", brokenRun(`missing-${i}`) as never);
                yield* q.arm("lane:main", at);
                yield* alarmAt(obj, at);
                // Its run ended by the lane's failure path, the tick armed to take the lane up.
                expect(Option.isNone(yield* q.run("main"))).toBe(true);
                expect((yield* q.wakeups).map((w) => w.key)).toContain("tick");
                expect((yield* meta)[FAILING] ?? "").toBe("");
              }
              // Each met the queue's own defect, and the lane says nothing of the repo.
              expect(logs.filter((l) => l.includes("was never recorded"))).toHaveLength(3);
              expect(yield* shown(obj)).toEqual([undefined]);
            }).pipe(Effect.provide(logged)),
        );
      }),
  );

  it.effect(
    "a lane's step clean in the alarm whose tick fails otherwise leaves nothing counted",
    () =>
      Effect.gen(function* () {
        reset();
        yield* objectWith(
          {},
          (s) =>
            Effect.gen(function* () {
              yield* s.repo.setMeta(
                FAILING,
                JSON.stringify({ since: 1_000, count: FAILING_AFTER, failure: "holds" }),
              );
              yield* s.store.arm("lane:main", 180_000);
              yield* s.store.arm("tick", 181_000);
            }),
          (obj) =>
            Effect.gen(function* () {
              expect(yield* shown(obj)).toEqual([said]);
              yield* alarmAt(obj, 181_000);
              expect([yield* counted, yield* shown(obj)]).toEqual([0, []]);
            }),
        );
      }),
  );

  it.effect("counts on through the review's wake between its ticks, and says so", () =>
    Effect.gen(function* () {
      reset();
      fixture.holds = true;
      let woken = 0;
      yield* objectWith(
        {},
        (s) => s.store.arm("tick", 1_000),
        (obj) =>
          Effect.gen(function* () {
            // The review asks for an alarm half a poll on, each time: between every two ticks.
            const counts: Array<number> = [];
            let at = 1_000;
            while ((yield* counted) < FAILING_AFTER) {
              yield* alarmAt(obj, at);
              counts.push(yield* counted);
              at = fixture.alarm ?? 0;
            }
            expect(counts).toEqual([1, 1, 2, 2, 3]);
            expect(woken).toBe(5);
            expect(yield* shown(obj)).toEqual([said]);
            // The review's next alarm, the tick not due: the line stays.
            yield* alarmAt(obj, at);
            expect([yield* counted, yield* shown(obj)]).toEqual([3, [said]]);
            yield* cleared(obj, fixture.alarm ?? 0);
          }).pipe(
            Effect.provideService(ReviewWake, {
              wake: Option.some(() =>
                Effect.sync(() => {
                  woken++;
                  return { next: Option.some(1_000 + woken * 30_000), limitedUntil: Option.none() };
                }),
              ),
            }),
          ),
      );
    }),
  );

  it.effect("keeps its line through an alarm that runs no step", () =>
    Effect.gen(function* () {
      reset();
      fixture.holds = true;
      yield* objectWith(
        {},
        (s) => s.store.arm("tick", 1_000),
        (obj) =>
          Effect.gen(function* () {
            const next = yield* ticks(obj, FAILING_AFTER);
            expect(yield* shown(obj)).toEqual([said]);
            const row = (yield* meta)[FAILING];
            const writes = fixture.queueFailingWrites.length;
            yield* alarmAt(obj, next - 50_000);
            // As it was: count, since and kind, and not written again.
            expect((yield* meta)[FAILING]).toBe(row);
            expect(fixture.queueFailingWrites).toHaveLength(writes);
            expect(yield* shown(obj)).toEqual([said]);
            yield* cleared(obj, next);
          }),
      );
    }),
  );

  it.effect("counts on through a webhook's wake inside the tick's gap", () =>
    Effect.gen(function* () {
      reset();
      fixture.holds = true;
      yield* objectWith(
        {},
        (s) => s.store.arm("tick", 1_000),
        (obj) =>
          Effect.gen(function* () {
            yield* alarmAt(obj, 1_000);
            // A webhook within the gap: its wake runs, the tick put off to the gap's end.
            yield* TestClock.setTime(5_000);
            yield* Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(QUIET)));
            yield* alarmAt(obj, fixture.alarm ?? 0);
            expect(yield* counted).toBe(1);
            yield* alarmAt(obj, fixture.alarm ?? 0);
            yield* alarmAt(obj, fixture.alarm ?? 0);
            expect([yield* counted, yield* shown(obj)]).toEqual([3, [said]]);
            yield* cleared(obj, fixture.alarm ?? 0);
          }),
      );
    }),
  );

  it.effect("counts on through a running job's own step between its ticks", () =>
    Effect.gen(function* () {
      reset();
      fixture.holds = true;
      yield* objectWith(
        {},
        (s) =>
          Effect.gen(function* () {
            yield* s.store.arm("tick", 1_000);
            yield* s.store.arm("lane:main", 16_000);
          }),
        (obj) =>
          Effect.gen(function* () {
            yield* alarmAt(obj, 1_000);
            // The lane's own step, between two ticks.
            yield* alarmAt(obj, 16_000);
            expect(yield* counted).toBe(1);
            yield* alarmAt(obj, fixture.alarm ?? 0);
            yield* alarmAt(obj, fixture.alarm ?? 0);
            expect([yield* counted, yield* shown(obj)]).toEqual([3, [said]]);
            yield* cleared(obj, fixture.alarm ?? 0);
          }),
      );
    }),
  );
  it.effect(
    "its lanes say so after three alarms in a row, on the queue's own timing, its runs swept as before; an alarm without it clears it",
    () =>
      Effect.gen(function* () {
        reset();
        fixture.holds = true;
        const logs: Array<string> = [];
        const logged = Logger.layer([
          Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
        ]);
        yield* objectWith(
          {},
          (s) => Effect.andThen(seed(true, {})(s), s.store.arm("tick", 1_000)),
          (obj) =>
            Effect.gen(function* () {
              const times: Array<number> = [];
              let at = 1_000;
              for (let i = 1; i <= FAILING_AFTER; i++) {
                yield* alarmAt(obj, at);
                expect(JSON.parse((yield* meta)[FAILING] ?? "")).toEqual({
                  since: 1_000,
                  count: i,
                  failure: "holds",
                });
                at = fixture.alarm ?? 0;
                times.push(at);
              }
              // The queue's own next wakeup each time, its tick a poll on: never backed off.
              expect(times).toEqual([61_000, 121_000, 181_000]);
              // The stack's run swept at its due time, as on any alarm.
              expect(fixture.calls).toEqual(expect.arrayContaining(["start"]));
              // The log says it each alarm, an error from the third.
              const said = logs.filter((l) => l.includes("a repo's queue"));
              expect(said.map((l) => /level=(\w+)/.exec(l)?.[1])).toEqual([
                "WARN",
                "WARN",
                "ERROR",
              ]);
              expect(said[2]).toContain("what it holds is of two kinds");
              const read = yield* obj.read(42, "o/r", []);
              expect(read.lanes.map((l) => l.unavailable)).toEqual([
                `its queue keeps failing, ${FAILING_AFTER} times since 1970-01-01T00:00:01.000Z: ${FAILURES.holds}`,
              ]);
              // An alarm whose tick fails otherwise, as the door's GitHub fails it: counted no more.
              fixture.holds = false;
              yield* alarmAt(obj, at);
              expect((yield* meta)[FAILING] ?? "").toBe("");
              expect((yield* obj.read(42, "o/r", [])).lanes).toEqual([]);
            }).pipe(Effect.provide(logged)),
        );
      }),
  );
});

const DAY = 86_400_000;

/** The object's repo store, as the test's fixture holds it. */
const store0 = () => (fixture.store as { store: Store.RepoStore["Service"] }).store;

/** Run `id`'s record settled outside the sweep, as a delivery settles one. */
const settleRun = (id: string) =>
  Effect.suspend(() =>
    (fixture.sql as SqlClient.SqlClient).unsafe(
      "UPDATE stack_records SET settled = 1 WHERE id = ?",
      [id],
    ),
  );

/** The `i`th of several stacks' queue jobs, as the queue names one. */
const runId = (i: number) => `${ID.slice(0, ID.lastIndexOf("/"))}/${i}`;

/** `n` stacks' jobs, closed, each run's record owing a stop it has yet to be seen for. */
const seedRuns =
  (n: number) =>
  (s: { readonly store: Store.QueueStore["Service"]; readonly repo: Store.RepoStore["Service"] }) =>
    Effect.gen(function* () {
      for (let i = 0; i < n; i++) {
        const id = `${runId(i)}`;
        yield* s.store.addJob({
          id,
          trunk: "main",
          pr: 1,
          spec: { ...JOB, id },
          startedAt: 0,
          deadline: 9e12,
        });
        yield* s.store.finishJob(
          id,
          { kind: "error", reason: "cancelled", agentUnavailable: null },
          1,
        );
        const record = { ...begun([1], [HEAD], TRUNK_SHA, false), ...STOP, version: 1 };
        yield* s.repo.transaction(
          s.store.writeStackRecord(id, 0, { version: 1, settled: false, record }),
        );
      }
    });

/** The SQLite statements `run` makes, by their text. */
const statementsOf = <A, E, R>(run: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const seen: Array<string> = [];
    const spies = (["all", "run", "get", "iterate"] as const).map((m) => {
      const original = StatementSync.prototype[m] as (...a: Array<unknown>) => unknown;
      return vi.spyOn(StatementSync.prototype, m).mockImplementation(function (
        this: StatementSync,
        ...args: Array<unknown>
      ) {
        seen.push(this.sourceSQL);
        return original.apply(this, args);
      } as never);
    });
    yield* run.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          for (const s of spies) s.mockRestore();
        }),
      ),
    );
    return seen;
  });

describe("the sweep's next time, kept", () => {
  for (const n of [1, 5])
    it.effect(
      `an alarm before it reads two rows more than idle, whatever the runs owing: ${n} owing`,
      () =>
        Effect.gen(function* () {
          reset();
          yield* objectWith({}, seedRuns(n), (obj) =>
            Effect.gen(function* () {
              // First seen: each run read and marked, due a minute on.
              yield* obj.alarm();
              expect(fixture.alarm).toBe(1_000 + SWEEP_FIRST_MS);
              const before = yield* statementsOf(alarmAt(obj, 16_000));
              // The queue's own 19, the runs owing, the time kept, and the limit kept: no record.
              expect(before.filter((s) => s.includes("stack_records"))).toEqual([
                "SELECT id FROM stack_records WHERE settled = 0 ORDER BY id",
              ]);
              expect(before.length).toBe(22);
              expect(fixture.calls.filter((c) => !c.startsWith("branch"))).toEqual([]);
              expect(fixture.alarm).toBe(1_000 + SWEEP_FIRST_MS);
              // The alarm already its time: not set again.
              expect(fixture.sets).toEqual([1_000 + SWEEP_FIRST_MS]);
              // At its time, swept in full: the limit read once, by the pass alone.
              const swept = yield* statementsOf(alarmAt(obj, 1_000 + SWEEP_FIRST_MS));
              expect(swept.filter((s) => s.includes("meta WHERE key"))).toHaveLength(13);
            }),
          );
        }),
    );

  it.effect("an alarm before it is brought no sooner than GitHub's limit kept since", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith({}, seedRuns(1), (obj) =>
        Effect.gen(function* () {
          yield* obj.alarm();
          expect(fixture.alarm).toBe(1_000 + SWEEP_FIRST_MS);
          // The review keeps a limit past the sweep's time: the sweep's alarm waits for it.
          const store = (fixture.store as { store: Store.RepoStore["Service"] }).store;
          yield* store.setMeta("rate_limit_until", "600000");
          fixture.alarm = null;
          yield* alarmAt(obj, 16_000);
          expect(fixture.alarm ?? 0).toBeGreaterThanOrEqual(600_000);
        }),
      );
    }),
  );

  it.effect("a run new to owing, or one settled, makes the next alarm sweep again", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith({}, seedRuns(1), (obj) =>
        Effect.gen(function* () {
          yield* obj.alarm();
          // Another stack's run comes to owe: seen at once, though the time kept is a minute on.
          yield* seedRuns(2)({
            store: (fixture.store as { context: Context.Context<Store.QueueStore> }).context.pipe(
              Context.get(Store.QueueStore),
            ),
            repo: (fixture.store as { store: Store.RepoStore["Service"] }).store,
          }).pipe(Effect.ignore);
          const read = yield* statementsOf(alarmAt(obj, 16_000));
          expect(
            read.some((s) => s.startsWith("SELECT") && s.includes("stack_records WHERE id")),
          ).toBe(true);
        }),
      );
    }),
  );

  it.effect(
    "a run the sweep cannot settle is tried at its back-off's times, though the object wakes every 15 s",
    () =>
      Effect.gen(function* () {
        reset();
        const tried: Array<number> = [];
        yield* objectWith(
          {},
          seed(false, { ...STOP, swept: { count: 0, at: -SWEEP_FIRST_MS } }),
          (obj) =>
            Effect.gen(function* () {
              fixture.sweepDue = () =>
                Effect.flatMap(Clock.currentTimeMillis, (now) => {
                  tried.push(now);
                  return Effect.fail(new Error("the record cannot be settled"));
                });
              for (let at = 1_000; at <= 1_000 + 3_600_000; at += 15_000) yield* alarmAt(obj, at);
            }),
        );
        // Each try waits its back-off from the one before, never a wake's 15 s: a minute, doubling.
        const gaps = tried.slice(1).map((t, i) => t - (tried[i] ?? 0));
        expect(gaps.length).toBeGreaterThan(0);
        expect(gaps.length).toBeLessThanOrEqual(6);
        for (const [i, g] of gaps.entries())
          expect(g, `try ${i + 2}`).toBeGreaterThanOrEqual(retryWait(i + 1));
      }),
  );
});

describe("the sweep's next time, as it is kept", () => {
  const DUE_NOW = { ...STOP, swept: { count: 0, at: -SWEEP_FIRST_MS } };
  for (const [what, row] of [
    ["not a time", JSON.stringify({ at: 9e18, runs: [ID] })],
    ["further ahead than a limit is kept", JSON.stringify({ at: 1_000 + 3 * DAY, runs: [ID] })],
    ["that does not decode", JSON.stringify({ at: 999_999 })],
  ] as const)
    it.effect(`one ${what} is none: swept in full, and the row written again`, () =>
      Effect.gen(function* () {
        reset();
        yield* objectWith({}, seed(false, DUE_NOW), (obj) =>
          Effect.gen(function* () {
            yield* store0().setMeta(SWEEP_NEXT, row);
            yield* obj.alarm();
            expect(fixture.calls).toContain("status");
            expect((yield* meta)[SWEEP_NEXT]).not.toBe(row);
          }),
        );
      }),
    );

  it.effect("one whose read dies is none: swept in full, and its alarm armed", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith({}, seed(false, DUE_NOW), (obj) =>
        Effect.gen(function* () {
          fixture.dies = [SWEEP_NEXT];
          yield* obj.alarm();
          expect(fixture.calls).toContain("status");
          expect(fixture.alarm).not.toBeNull();
        }),
      );
    }),
  );

  it.effect(
    "its runs are the ones the pass left owing: one settled beside one failing keeps its back-off",
    () =>
      Effect.gen(function* () {
        reset();
        yield* objectWith({}, seedRuns(2), (obj) =>
          Effect.gen(function* () {
            yield* obj.alarm();
            const tried: Array<string> = [];
            fixture.sweepDue = (id: string) =>
              Effect.suspend(() => {
                tried.push(id);
                return id === runId(0)
                  ? Effect.succeed({ next: undefined, ran: true } satisfies Swept)
                  : Effect.fail(new Error("the record cannot be settled"));
              });
            yield* alarmAt(obj, 1_000 + SWEEP_FIRST_MS);
            expect(tried).toEqual([runId(0), runId(1)]);
            expect(JSON.parse((yield* meta)[SWEEP_NEXT] ?? "{}").runs).toEqual([runId(1)]);
            // A wake 15 s on, the settled one no longer owing: nothing tried.
            yield* settleRun(runId(0));
            yield* alarmAt(obj, 1_000 + SWEEP_FIRST_MS + 15_000);
            expect(tried).toEqual([runId(0), runId(1)]);
          }),
        );
      }),
  );

  it.effect("a run found gone is no run kept owing", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith({}, seedRuns(2), (obj) =>
        Effect.gen(function* () {
          yield* obj.alarm();
          fixture.gone = [runId(0)];
          fixture.sweepDue = () => Effect.fail(new Error("the record cannot be settled"));
          yield* alarmAt(obj, 1_000 + SWEEP_FIRST_MS);
          expect(JSON.parse((yield* meta)[SWEEP_NEXT] ?? "{}").runs).toEqual([runId(1)]);
        }),
      );
    }),
  );

  it.effect("holds as far ahead as a limit is kept, and no further", () => {
    const kept = (at: number) => Option.some({ at, runs: ["a"] });
    expect(notDueBefore(kept(1_000 + DAY), ["a"], 1_000)).toBe(1_000 + DAY);
    expect(notDueBefore(kept(1_000 + DAY + 1), ["a"], 1_000)).toBeUndefined();
    return Effect.void;
  });

  it.effect("compares the runs by id, not by their number", () => {
    const kept = Option.some({ at: 100_000, runs: ["a", "b"] });
    expect(notDueBefore(kept, ["a", "b"], 1_000)).toBe(100_000);
    expect(notDueBefore(kept, ["a", "c"], 1_000)).toBeUndefined();
    expect(notDueBefore(kept, ["b", "a"], 1_000)).toBeUndefined();
    expect(notDueBefore(kept, ["a"], 1_000)).toBeUndefined();
    return Effect.void;
  });

  it.effect("the skip keeps the floor from now, and the limit kept unreadable sweeps in full", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith({}, seedRuns(1), (obj) =>
        Effect.gen(function* () {
          yield* obj.alarm();
          const due = 1_000 + SWEEP_FIRST_MS;
          fixture.alarm = null;
          yield* alarmAt(obj, due - 1);
          expect(fixture.alarm).toBe(due - 1 + ALARM_FLOOR_MS);
          fixture.alarm = null;
          fixture.dies = ["rate_limit_until"];
          yield* alarmAt(obj, due - 500);
          // Swept in full, which retries a minute on as on any failure.
          expect(fixture.alarm).toBe(due - 500 + RETRY_FIRST_MS);
        }),
      );
    }),
  );

  it.effect("is cleared once nothing owes", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith({}, seedRuns(1), (obj) =>
        Effect.gen(function* () {
          yield* obj.alarm();
          expect((yield* meta)[SWEEP_NEXT]).not.toBe("");
          fixture.sweepDue = () => Effect.succeed({ next: undefined, ran: true } satisfies Swept);
          yield* alarmAt(obj, 1_000 + SWEEP_FIRST_MS);
          expect((yield* meta)[SWEEP_NEXT]).toBe("");
        }),
      );
    }),
  );
});

describe("GitHub's rate limit the sweep meets, bounded", () => {
  it.effect(
    "met deleting a ref, a live layer's stop owed: the stop asked, the limit kept, the next run not asked",
    () =>
      Effect.gen(function* () {
        reset();
        const [a, b] = [runId(0), runId(1)];
        yield* objectWith(
          {},
          (s) =>
            Effect.gen(function* () {
              yield* seedRuns(2)(s);
              for (const [id, as] of [
                [a, { ...STOP, refs: { owed: [], gone: [restackRef(a, 1)] } }],
                [b, { ...OVER, refs: { owed: [], gone: [restackRef(b, 1)] } }],
              ] as const) {
                const record = {
                  ...begun([1], [HEAD], TRUNK_SHA, false),
                  ...as,
                  swept: { count: 0, at: -SWEEP_FIRST_MS },
                  version: 2,
                };
                yield* s.repo.transaction(
                  s.store.writeStackRecord(id, 1, { version: 2, settled: false, record }),
                );
              }
            }),
          (obj) =>
            Effect.gen(function* () {
              fixture.held = "running";
              fixture.limitedRefs = [restackRef(a, 1)];
              fixture.limit = () => new GitHubRateLimited({ until: DateTime.makeUnsafe(600_000) });
              yield* obj.alarm();
              expect(fixture.calls).toEqual([`deleteRef ${restackRef(a, 1)}`, "status", "cancel"]);
              expect((yield* meta).rate_limit_until).toBe("600000");
              expect(fixture.alarm).toBe(600_000);
            }),
        );
      }),
  );

  it.effect("met as a run's sweep fails, ends the pass: the next run is not asked", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith({}, seedRuns(2), (obj) =>
        Effect.gen(function* () {
          yield* obj.alarm();
          const tried: Array<string> = [];
          fixture.sweepDue = (id: string) =>
            Effect.suspend(() => {
              tried.push(id);
              return Effect.fail(new GitHubRateLimited({ until: DateTime.makeUnsafe(600_000) }));
            });
          yield* alarmAt(obj, 1_000 + SWEEP_FIRST_MS);
          expect(tried).toEqual([runId(0)]);
        }),
      );
    }),
  );

  const DUE_NOW = { ...STOP, swept: { count: 0, at: -SWEEP_FIRST_MS } };
  it.effect("is capped as a kept limit is, for the limit, the alarm and the next time alike", () =>
    Effect.gen(function* () {
      reset();
      yield* objectWith({}, seed(false, DUE_NOW), (obj) =>
        Effect.gen(function* () {
          const at = 10 * DAY;
          fixture.sweepDue = () =>
            Effect.succeed({ next: 999_999, ran: true, limited: at + 10 * DAY } satisfies Swept);
          yield* alarmAt(obj, at);
          const capped = at + DAY;
          expect((yield* meta).rate_limit_until).toBe(String(capped));
          expect(fixture.alarm).toBe(capped);
          expect(JSON.parse((yield* meta)[SWEEP_NEXT] ?? "{}").at).toBe(capped);
          // One under the cap, from the clock as it is.
          fixture.sweepDue = () =>
            Effect.succeed({
              next: 999_999,
              ran: true,
              limited: capped + 600_000,
            } satisfies Swept);
          yield* alarmAt(obj, capped);
          expect((yield* meta).rate_limit_until).toBe(String(capped + 600_000));
        }),
      );
    }),
  );

  it.effect("a pass it holds is no failed pass, though a run before it failed", () =>
    Effect.gen(function* () {
      reset();
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      yield* objectWith({}, seedRuns(2), (obj) =>
        Effect.gen(function* () {
          yield* obj.alarm();
          yield* store0().setMeta(SWEEP_FAILING, JSON.stringify({ since: 1, count: 3 }));
          fixture.failingWrites = [];
          fixture.sweepDue = (id: string) =>
            id === runId(0)
              ? Effect.fail(new Error("the record cannot be settled"))
              : Effect.succeed({ next: 999_999, ran: true, limited: 600_000 } satisfies Swept);
          logs.length = 0;
          yield* alarmAt(obj, 1_000 + SWEEP_FIRST_MS);
          expect(fixture.failingWrites).toEqual([]);
          expect(logs.filter((l) => l.includes("stack sweep"))).toEqual([]);
        }).pipe(Effect.provide(logged)),
      );
    }),
  );
});

describe("GitHub's rate limit the sweep meets", () => {
  it.effect(
    "ends the pass: no other run is asked, a count of failures stands, a later limit kept stays",
    () =>
      Effect.gen(function* () {
        reset();
        yield* objectWith({}, seedRuns(2), (obj) =>
          Effect.gen(function* () {
            yield* obj.alarm();
            const store = (fixture.store as { store: Store.RepoStore["Service"] }).store;
            yield* store.setMeta(SWEEP_FAILING, JSON.stringify({ since: 1, count: 2 }));
            fixture.failingWrites = [];
            yield* store.setMeta("rate_limit_until", "0");
            let asked = 0;
            fixture.sweepDue = () => {
              asked++;
              return Effect.succeed({ next: 999_999, ran: true, limited: 600_000 } satisfies Swept);
            };
            yield* alarmAt(obj, 1_000 + SWEEP_FIRST_MS + 4 * SWEEP_FIRST_MS);
            expect(asked).toBe(1);
            expect(fixture.failingWrites).toEqual([]);
            expect((yield* meta).rate_limit_until).toBe("600000");
            // A limit kept later than the one met stays as it is.
            yield* store.setMeta("rate_limit_until", "900000");
            yield* store.setMeta(SWEEP_NEXT, "");
            yield* alarmAt(obj, 900_000);
            expect((yield* meta).rate_limit_until).toBe("900000");
            // A limit met that lifted already: the next alarm no sooner than the floor.
            expect(fixture.alarm).toBe(900_000 + ALARM_FLOOR_MS);
          }),
        );
      }),
  );

  const DUE_NOW = { ...STOP, swept: { count: 0, at: -SWEEP_FIRST_MS } };
  for (const [how, sweepDue] of [
    [
      "settling a run",
      () => Effect.succeed({ next: 999_999, ran: true, limited: 600_000 } satisfies Swept),
    ],
    [
      "as its sweep fails",
      () => Effect.fail(new GitHubRateLimited({ until: DateTime.makeUnsafe(600_000) })),
    ],
  ] as const)
    it.effect(`is kept as the review keeps one, and nothing is asked before it lifts: ${how}`, () =>
      Effect.gen(function* () {
        reset();
        yield* objectWith({}, seed(false, DUE_NOW), (obj) =>
          Effect.gen(function* () {
            let asked = 0;
            fixture.sweepDue = () => {
              asked++;
              return sweepDue() as Effect.Effect<Swept, unknown>;
            };
            yield* obj.alarm();
            expect(asked).toBe(1);
            expect((yield* meta).rate_limit_until).toBe("600000");
            expect(fixture.alarm).toBe(600_000);
            // Neither a failure of its own, nor counted.
            expect(fixture.failingWrites).toEqual([]);
            // A wake before it lifts asks nothing.
            yield* alarmAt(obj, 300_000);
            expect(asked).toBe(1);
            // Lifted: swept again.
            fixture.sweepDue = () => {
              asked++;
              return Effect.succeed({ next: undefined, ran: true } satisfies Swept);
            };
            yield* alarmAt(obj, 600_000);
            expect(asked).toBe(2);
          }),
        );
      }),
    );
});
