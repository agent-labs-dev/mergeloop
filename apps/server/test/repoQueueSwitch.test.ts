// The switch as a repository's object reads it (`RepoQueue.ts`): at each alarm, the runners' port
// is given to the queue only where the switch is on and the runners are bound; a runner's notice
// is taken while the runners are bound, the switch on or off, as the switch stops new starts only.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import type { GitHub } from "@mergeloop/github";
import { Job, Sender } from "@mergeloop/sandbox";
import * as Store from "@mergeloop/store";
import { SecretRows } from "@mergeloop/vault";
import { DoorMessage } from "@mergeloop/webhooks";
import { Projection, Workspaces } from "@mergeloop/workspace";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import {
  delivered,
  failure,
  output,
  rebaseJob,
  rebaseOf,
} from "../../../packages/requester/test/support.ts";
import { RETRY_FIRST_MS } from "../src/Hosted.ts";
import type { AppNow } from "../src/QueueEnv.ts";

const fixture = vi.hoisted(() => ({
  construct: undefined as unknown,
  store: undefined as unknown,
  sql: undefined as unknown,
  app: undefined as unknown,
  keys: [] as Array<string>,
  alarm: null as number | null,
  runners: undefined as unknown,
  given: [] as Array<{ readonly port: boolean; readonly billing: unknown }>,
  asked: [] as Array<string>,
  /** What each runner tells of its job's end: gone, a delivery, or a failure to answer. */
  told: "gone" as "gone" | "delivered" | "fails" | "given",
  /** The delivery a runner tells where `told` is "given". */
  given_: undefined as unknown,
  /** The last port's deps, as the object built them. */
  deps: undefined as
    | {
        asked: (id: string, r: string | undefined) => Effect.Effect<void, unknown>;
        stackWritten: (
          id: string,
          version: number,
          next: { version: number; settled: boolean; record: unknown },
        ) => Effect.Effect<boolean, unknown>;
      }
    | undefined,
  /** The delivered request's own runner's key: the one that holds its attempt. */
  ownKey: "",
  /** Run while the alarm runs, its run then failing; none for a run as the door's. */
  during: undefined as Effect.Effect<unknown> | undefined,
  /** Run as the alarm's run ends, after it read the queue's next wake-up, before its own end. */
  afterRan: undefined as Effect.Effect<unknown, unknown> | undefined,
  /** Every time the object set its alarm at, in order. */
  sets: [] as Array<number>,
  starts: [] as Array<boolean | undefined>,
}));

// Capture the real object's two-stage construction; no worker platform is needed in this test.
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
// The runners' object is the Sandbox's, which the mocked platform does not make: the test's own.
vi.mock("../src/Runners.ts", async (original) => ({
  ...(await original<typeof import("../src/Runners.ts")>()),
  runnersUnlessDev: Effect.sync(() =>
    fixture.runners === undefined ? Option.none() : Option.some(fixture.runners),
  ),
}));
// The port as the object builds it, what it may start recorded.
vi.mock("../src/SandboxPort.ts", async (original) => {
  const actual = await original<typeof import("../src/SandboxPort.ts")>();
  return {
    ...actual,
    portOf: (deps: Parameters<typeof actual.portOf>[0]) => {
      fixture.starts.push(deps.starts);
      fixture.deps = deps;
      return actual.portOf(deps);
    },
  };
});
vi.mock("@alchemy.run/cloudflare/D1/SQL", () => ({
  D1: () => Effect.sync(() => fixture.sql),
}));
vi.mock("../src/QueueStore.ts", async (original) => ({
  ...(await original<typeof import("../src/QueueStore.ts")>()),
  buildStore: () => Effect.sync(() => fixture.store),
}));
vi.mock("../src/Services.ts", () => ({
  storesOn: () =>
    Layer.mergeAll(
      Layer.succeed(SecretRows, {} as never),
      // Read only where a port is built, and nothing asked of it here.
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
    readApp: Effect.sync(() => fixture.app as AppNow),
    appClients: (app: AppNow) =>
      Effect.sync(() => {
        fixture.keys.push(Redacted.value(app.creds.pem));
        return {
          github: {} as GitHub["Service"],
          gitData: {} as never,
          nodeIdOf: () => Effect.succeed("R_node"),
        };
      }),
    // No external step runs: this test observes what the queue is given.
    queueEnv: (_held: unknown, given: { readonly port?: unknown; readonly billing: unknown }) => {
      fixture.given.push({ port: given.port !== undefined, billing: given.billing });
      // What the test asks to happen while the alarm runs, and whether its run then fails.
      const during = fixture.during;
      const afterRan = fixture.afterRan;
      if (afterRan !== undefined)
        return Layer.effectDiscard(Effect.addFinalizer(() => Effect.orDie(afterRan))).pipe(
          Layer.provideMerge(actual.doorEnv),
        );
      if (during === undefined) return actual.doorEnv;
      return Layer.effectDiscard(
        Effect.andThen(during, Effect.die(new Error("the alarm's run failed"))),
      ).pipe(Layer.provideMerge(actual.doorEnv));
    },
  };
});

import "../src/RepoQueue.ts";

const objectWith = <A>(
  o: { readonly sandbox?: string; readonly runners: boolean; readonly repo?: boolean },
  use: (obj: {
    readonly alarm: () => Effect.Effect<void>;
    readonly notice: (text: string) => Effect.Effect<string, unknown>;
    readonly start: (repoId: number, delayMs: number) => Effect.Effect<string, unknown>;
    readonly deliver: (message: unknown) => Effect.Effect<unknown, unknown>;
  }) => Effect.Effect<A, unknown>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(
        Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
          Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
        ),
      );
      const store = Context.get(context, Store.RepoStore);
      if (o.repo !== false) yield* store.setMeta("door.repo_id", "42");
      fixture.starts = [];
      fixture.sets = [];
      fixture.sql = Context.get(context, SqlClient.SqlClient);
      fixture.store = {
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
      };
      fixture.app = { creds: { id: 1, pem: Redacted.make("a private key") }, webhookSecret: true };
      fixture.asked = [];
      // Each runner has no job's end to tell (gone): what reached it is what was asked of it.
      fixture.runners = o.runners
        ? {
            getByName: (key: string) => ({
              result: (attempt: number) =>
                Effect.suspend(() => {
                  fixture.asked.push(`result ${attempt}`);
                  if (fixture.told === "fails")
                    return Effect.fail(new Error("the runner's own words, fake-secret"));
                  return Effect.succeed(
                    fixture.told === "given"
                      ? { _tag: "Delivered", delivered: fixture.given_ }
                      : fixture.told === "delivered"
                        ? { _tag: "Delivered", delivered: DELIVERED }
                        : { _tag: "Gone" },
                  );
                }),
              // A delivered job's attempt, as the runner tells it is ending: the one awaited.
              status: () =>
                Effect.succeed(
                  fixture.told === "delivered" && key === fixture.ownKey
                    ? { attempt: 1, digest: DELIVERED.digest, state: "Notifying" }
                    : undefined,
                ),
              start: () => Effect.die("no job starts here"),
              cancel: () => Effect.void,
              ack: (attempt: number) =>
                Effect.sync(() => void fixture.asked.push(`ack ${attempt}`)),
            }),
          }
        : undefined;
      fixture.given = [];
      const initialize = fixture.construct as Effect.Effect<
        Effect.Effect<{
          alarm: () => Effect.Effect<void>;
          notice: (text: string) => Effect.Effect<string, unknown>;
          start: (repoId: number, delayMs: number) => Effect.Effect<string, unknown>;
          deliver: (message: unknown) => Effect.Effect<unknown, unknown>;
        }>
      >;
      const outer = yield* initialize.pipe(
        Effect.provideService(Cloudflare.DurableObjectState, {} as never),
      );
      // The activation's platform context, which a job's fact is handed over in.
      const obj = yield* outer.pipe(Effect.provideService(RuntimeContext, {} as never));
      return yield* use(obj);
    }),
  ).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            MERGELOOP_QUEUE: "true",
            MERGELOOP_PUBLIC_URL: "https://mergeloop.example.com",
            MERGELOOP_SECRET_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
            ...(o.sandbox === undefined ? {} : { MERGELOOP_SANDBOX: o.sandbox }),
          },
        }),
      ),
    ),
  );

const alarmWith = (o: { readonly sandbox?: string; readonly runners: boolean }) =>
  objectWith(o, (obj) => Effect.as(obj.alarm(), fixture.given));

/** A runner's notice of a job of this repository's (42, installation 7). */
const NOTICE = Sender.encode({
  who: { requesterTag: "queue", installationId: 7, repoId: 42, requesterId: "q/1/1/0" },
  attempt: 1,
});

/** That job's end, delivered: a rebase, its queue job not one the object holds. */
const DELIVERED = (() => {
  const d = delivered(rebaseOf(rebaseJob()), output());
  return {
    ...d,
    who: { ...d.who, installationId: 7, repoId: 42, requesterId: "q/1/1/0" },
    request: { ...d.request, installationId: 7, repoId: 42, requesterId: "q/1/1/0" },
  };
})();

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

describe("the switch, as a repository's alarm reads it", () => {
  it.effect("gives the queue the runners' port where it is on and the runners are bound", () =>
    Effect.gen(function* () {
      expect((yield* alarmWith({ sandbox: "true", runners: true })).map((g) => g.port)).toEqual([
        true,
      ]);
    }),
  );

  it.effect("gives it none where the switch is off, unset, or the runners unbound", () =>
    Effect.gen(function* () {
      for (const o of [
        { sandbox: "false", runners: true },
        { runners: true },
        { sandbox: "TRUE", runners: true },
        { sandbox: "true", runners: false },
      ])
        expect((yield* alarmWith(o)).map((g) => g.port)).toEqual([false]);
    }),
  );

  it.effect("takes a runner's notice while the runners are bound, the switch on or off", () =>
    Effect.gen(function* () {
      for (const sandbox of ["true", "false"]) {
        const taken = yield* objectWith({ sandbox, runners: true }, (obj) => obj.notice(NOTICE));
        expect([sandbox, taken, fixture.asked]).toEqual([sandbox, "gone", ["result 1"]]);
        // Its port starts a job only where the switch is on.
        expect(fixture.starts).toEqual([sandbox === "true"]);
      }
    }),
  );

  it.effect("answers a notice off where no runners are bound, asking nothing", () =>
    Effect.gen(function* () {
      const taken = yield* objectWith({ sandbox: "true", runners: false }, (obj) =>
        obj.notice(NOTICE),
      );
      expect([taken, fixture.asked]).toEqual(["off", []]);
    }),
  );

  it.effect("drops a notice where the object holds no repository, asking no runner", () =>
    Effect.gen(function* () {
      const taken = yield* objectWith({ sandbox: "true", runners: true, repo: false }, (obj) =>
        obj.notice(NOTICE),
      );
      expect([taken, fixture.asked]).toEqual(["dropped", []]);
    }),
  );

  it.effect("takes a delivered end, acking it to the runner", () =>
    Effect.gen(function* () {
      fixture.told = "delivered";
      const taken = yield* objectWith({ sandbox: "false", runners: true }, (obj) =>
        obj.notice(NOTICE),
      );
      fixture.told = "gone";
      // Its queue job is gone from the object: nothing taken into it, but the end is acked.
      expect([taken, fixture.asked]).toEqual(["acked", ["result 1", "ack 1"]]);
    }),
  );

  it.effect("takes a review's delivery into its own store by the attempt's record, then acks", () =>
    Effect.gen(function* () {
      fixture.told = "given";
      const head = "a".repeat(40);
      const result = yield* objectWith({ sandbox: "false", runners: true }, (obj) =>
        Effect.gen(function* () {
          const { context } = fixture.store as { context: Context.Context<Store.ReviewStore> };
          const reviews = Context.get(context, Store.ReviewStore);
          const r = yield* reviews.startReview(1 as never, head, Option.none(), Option.none(), 0);
          const c = Option.getOrThrow(yield* reviews.claimReview(600_000, 0));
          yield* reviews.attemptAwaited({ review: r.id, kind: "review", attempt: c.claim }, 0);
          // Its run told the PR's head moved: the review dropped, its attempt concluded.
          const requesterId = `r/1/${r.id}/${c.claim}`;
          const d = delivered(rebaseOf(rebaseJob()), failure("HeadMoved"), null, "review");
          const who = { requesterTag: "review", installationId: 7, repoId: 42, requesterId };
          fixture.given_ = {
            ...d,
            who,
            request: { ...d.request, ...who, task: "review", expectedHead: head },
          };
          const taken = yield* obj.notice(Sender.encode({ who, attempt: 1 }));
          return [taken, Option.getOrThrow(yield* reviews.review(r.id)).status] as const;
        }),
      );
      fixture.told = "gone";
      expect([...result, fixture.asked]).toEqual(["acked", "stale", ["result 1", "ack 1"]]);
    }),
  );

  it.effect("logs a notice that failed in the object by its tag alone", () =>
    Effect.gen(function* () {
      fixture.told = "fails";
      const logs: Array<string> = [];
      const exit = yield* objectWith({ sandbox: "true", runners: true }, (obj) =>
        Effect.exit(obj.notice(NOTICE)),
      ).pipe(
        Effect.provide(
          Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
        ),
      );
      fixture.told = "gone";
      expect(exit._tag).toBe("Failure");
      const failed = logs.filter((l) => l.includes("failed in its object"));
      expect(failed).toHaveLength(1);
      expect(failed[0]).toContain("failure=RunnerUnavailable");
      expect(failed[0]).not.toContain("fake-secret");
    }),
  );
});

describe("the alarm's own next alarm", () => {
  const ALARMED = { sandbox: "false", runners: false } as const;

  it.effect("keeps a wake-up set while it ran, though its own run failed and asks for later", () =>
    Effect.gen(function* () {
      fixture.alarm = null;
      const at = yield* objectWith(ALARMED, (obj) =>
        Effect.gen(function* () {
          // While it runs, a wake-up is set for now (the door's start, as a fact's would).
          fixture.during = Effect.orDie(obj.start(42, 0));
          yield* obj.alarm();
          fixture.during = undefined;
          return fixture.alarm;
        }),
      );
      // Not moved to the failed run's retry: the wake-up set while it ran, at now, stands.
      expect(at).toBe(0);
    }),
  );

  it.effect("sets a delivery's due wake-up past the time the running alarm fired at", () =>
    Effect.gen(function* () {
      fixture.alarm = null;
      const result = yield* objectWith(ALARMED, (obj) =>
        Effect.gen(function* () {
          // A wake-up due now (the test's clock, 0): the alarm that then fires, at 0.
          yield* Effect.orDie(obj.start(42, 0));
          fixture.sets = [];
          // While it runs, a delivery comes, the queue's wake-up still due, in the same millisecond.
          fixture.during = Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(QUIET)));
          yield* obj.alarm();
          fixture.during = undefined;
          return { at: fixture.alarm, sets: fixture.sets };
        }),
      );
      // Never the firing alarm's own time, which the platform refuses; a millisecond on, it stands.
      expect(result.sets).toEqual([1]);
      expect(result.at).toBe(1);
    }),
  );

  it.effect("keeps a delivery's later wake-up that came after it read the queue's next", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      fixture.alarm = 1_000;
      const result = yield* objectWith(ALARMED, (obj) =>
        Effect.gen(function* () {
          // GitHub's rate limit holds the queue until a minute on: what wakes it is later.
          yield* (fixture.store as { store: Store.RepoStore["Service"] }).store.setMeta(
            "rate_limit_until",
            "60000",
          );
          fixture.sets = [];
          // The alarm has read the queue's next (none); a delivery then wakes the queue.
          fixture.afterRan = Effect.andThen(
            TestClock.setTime(1_100),
            obj.deliver(Schema.encodeSync(DoorMessage)(QUIET)),
          );
          yield* obj.alarm();
          fixture.afterRan = undefined;
          return { at: fixture.alarm, sets: fixture.sets };
        }),
      );
      // Its own, past, stood for nothing later: the wake-up is set when the queue may run.
      expect(result).toEqual({ at: 60_000, sets: [60_000] });
    }),
  );

  it.effect("drops its own alarm, though a wake-up was set before it began", () =>
    Effect.gen(function* () {
      fixture.alarm = null;
      const at = yield* objectWith(ALARMED, (obj) =>
        Effect.gen(function* () {
          // Set before the alarm: the one that then fires.
          yield* Effect.orDie(obj.start(42, 0));
          fixture.during = Effect.void;
          yield* obj.alarm();
          fixture.during = undefined;
          return fixture.alarm;
        }),
      );
      // Its own, at now, is not kept: the failed run's first retry is the next alarm.
      expect(at).toBe(RETRY_FIRST_MS);
    }),
  );

  it.effect("keeps a fact's wake-up set while it ran, at the very time the alarm fired at", () =>
    Effect.gen(function* () {
      // The alarm fires on time: it stands at now (the test's clock, 0) as it runs.
      fixture.alarm = 0;
      fixture.told = "delivered";
      fixture.ownKey = yield* Job.keyOf(DELIVERED.who);
      const result = yield* objectWith({ sandbox: "true", runners: true }, (obj) =>
        Effect.gen(function* () {
          // The delivered job is one of the object's own, its row open, the lane waiting on it.
          const store = Context.get(
            (fixture.store as { context: Context.Context<Store.QueueStore> }).context,
            Store.QueueStore,
          );
          yield* Effect.orDie(
            (fixture.store as { store: Store.RepoStore["Service"] }).store.transaction(
              store.addJob({
                id: "R_node/main/1/1/0",
                trunk: "main",
                pr: 1,
                spec: { ...rebaseJob(), id: "R_node/main/1/1/0" },
                startedAt: 0,
                deadline: 3_600_000,
              }),
            ),
          );
          // While it runs, the job's end is taken: its fact wakes the lane, due now.
          fixture.during = Effect.orDie(obj.notice(NOTICE));
          yield* obj.alarm();
          fixture.during = undefined;
          const row = Option.getOrThrow(yield* Effect.orDie(store.job("R_node/main/1/1/0")));
          return { alarm: fixture.alarm, finished: Option.isSome(row.result) };
        }),
      );
      fixture.told = "gone";
      // The job's end went into the queue (`jobFinished`), and its wake-up stands at now, not
      // the failed run's retry a minute out.
      expect(result.finished).toBe(true);
      expect(result.alarm).toBe(1);
      expect(fixture.sets).not.toContain(0);
    }),
  );

  it.effect(
    "keeps a job's fact's later wake-up that came after the alarm read the queue's next",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);
        fixture.alarm = 1_000;
        fixture.told = "delivered";
        fixture.ownKey = yield* Job.keyOf(DELIVERED.who);
        const result = yield* objectWith({ sandbox: "true", runners: true }, (obj) =>
          Effect.gen(function* () {
            const repo = (fixture.store as { store: Store.RepoStore["Service"] }).store;
            const store = Context.get(
              (fixture.store as { context: Context.Context<Store.QueueStore> }).context,
              Store.QueueStore,
            );
            // GitHub's rate limit holds the queue until a minute on: what wakes it is later.
            yield* repo.setMeta("rate_limit_until", "60000");
            yield* Effect.orDie(
              repo.transaction(
                store.addJob({
                  id: "R_node/main/1/1/0",
                  trunk: "main",
                  pr: 1,
                  spec: { ...rebaseJob(), id: "R_node/main/1/1/0" },
                  startedAt: 1_000,
                  deadline: 3_600_000,
                }),
              ),
            );
            fixture.sets = [];
            // The alarm has read the queue's next; the job's end is then taken, its fact waking it.
            fixture.afterRan = Effect.andThen(TestClock.setTime(1_100), obj.notice(NOTICE));
            yield* obj.alarm();
            fixture.afterRan = undefined;
            const row = Option.getOrThrow(yield* Effect.orDie(store.job("R_node/main/1/1/0")));
            return { at: fixture.alarm, sets: fixture.sets, finished: Option.isSome(row.result) };
          }),
        );
        fixture.told = "gone";
        expect(result).toEqual({ at: 60_000, sets: [60_000], finished: true });
      }),
  );

  it.effect("records on a job's row what its runner is about to be asked, through its door", () =>
    Effect.gen(function* () {
      const asked = yield* objectWith({ sandbox: "true", runners: true }, (obj) =>
        Effect.gen(function* () {
          const store = Context.get(
            (fixture.store as { context: Context.Context<Store.QueueStore> }).context,
            Store.QueueStore,
          );
          yield* Effect.orDie(
            (fixture.store as { store: Store.RepoStore["Service"] }).store.transaction(
              store.addJob({
                id: "R_node/main/2/1/0",
                trunk: "main",
                pr: 2,
                spec: { ...rebaseJob(), id: "R_node/main/2/1/0" },
                startedAt: 0,
                deadline: 3_600_000,
              }),
            ),
          );
          // A notice builds the object's port: its deps are the object's own.
          yield* Effect.exit(obj.notice(NOTICE));
          const deps = fixture.deps;
          if (deps === undefined) throw new Error("no port built");
          yield* Effect.orDie(deps.asked("R_node/main/2/1/0", "q/2/1/0"));
          return Option.getOrThrow(yield* Effect.orDie(store.job("R_node/main/2/1/0"))).asked;
        }),
      );
      expect(asked).toEqual(Option.some("q/2/1/0"));
    }),
  );

  it.effect("claims no review with the switch on: the review worker runs nowhere yet", () =>
    Effect.gen(function* () {
      const review = yield* objectWith({ sandbox: "true", runners: true }, (obj) =>
        Effect.gen(function* () {
          const reviews = Context.get(
            (fixture.store as { context: Context.Context<Store.ReviewStore> }).context,
            Store.ReviewStore,
          );
          const r = yield* reviews.startReview(
            1 as never,
            "h".repeat(40),
            Option.none(),
            Option.none(),
            0,
          );
          yield* obj.alarm();
          return Option.getOrThrow(yield* reviews.review(r.id));
        }),
      );
      expect([review.status, review.claim, review.attempts]).toEqual(["pending", 0, 0]);
    }),
  );

  it.effect("writes a stack's record through its door, only over the version read", () =>
    Effect.gen(function* () {
      const written = yield* objectWith({ sandbox: "true", runners: true }, (obj) =>
        Effect.gen(function* () {
          const store = Context.get(
            (fixture.store as { context: Context.Context<Store.QueueStore> }).context,
            Store.QueueStore,
          );
          // A notice builds the object's port: its deps are the object's own.
          yield* Effect.exit(obj.notice(NOTICE));
          const deps = fixture.deps;
          if (deps === undefined) throw new Error("no port built");
          const next = (version: number) => ({ version, settled: false, record: { version } });
          const made = [
            yield* Effect.orDie(deps.stackWritten("R_node/main/3/1/0", 0, next(1))),
            yield* Effect.orDie(deps.stackWritten("R_node/main/3/1/0", 0, next(1))),
            yield* Effect.orDie(deps.stackWritten("R_node/main/3/1/0", 1, next(2))),
          ];
          return { made, now: yield* Effect.orDie(store.stackRecord("R_node/main/3/1/0")) };
        }),
      );
      expect(written).toEqual({ made: [true, false, true], now: Option.some({ version: 2 }) });
    }),
  );
});
