// The switch as a repository's object reads it (`RepoQueue.ts`): at each alarm, the runners' port
// is given to the queue only where the switch is on and the runners are bound; a runner's notice
// is taken while the runners are bound, the switch on or off, as the switch stops new starts only.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { type GitHub, GitHubRateLimited, MAX_RATE_LIMIT_SECS } from "@mergeloop/github";
import { Job, Sender } from "@mergeloop/sandbox";
import * as Store from "@mergeloop/store";
import { SecretRows } from "@mergeloop/vault";
import { DoorMessage } from "@mergeloop/webhooks";
import { Projection, Workspaces } from "@mergeloop/workspace";
import { RuntimeContext } from "alchemy/RuntimeContext";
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
import {
  delivered,
  failure,
  output,
  rebaseJob,
  rebaseOf,
} from "../../../packages/requester/test/support.ts";
import { ALARM_FLOOR_MS, FAILING_AFTER, RETRY_FIRST_MS } from "../src/Hosted.ts";
import type { AppNow } from "../src/QueueEnv.ts";
import {
  MAX_TIME_MS,
  REVIEW_FAILING,
  REVIEW_WALL_MS,
  ReviewWake,
  type ReviewWakeAnswer,
} from "../src/ReviewAlarm.ts";

const fixture = vi.hoisted(() => ({
  /** A delivery's failure, as its settle meets it, where a test makes one: none, taken. */
  deliverFails: undefined as (() => unknown) | undefined,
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
  /** Where it says so of a time, setting the alarm at it fails. */
  setFails: undefined as ((at: number) => boolean) | undefined,
  /** Where it says so of a key, reading it from `meta` dies. */
  metaDies: undefined as ((key: string) => boolean) | undefined,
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
      const port = actual.portOf(deps);
      const delivered: typeof port.adapter.delivered = (d) =>
        fixture.deliverFails === undefined
          ? port.adapter.delivered(d)
          : Effect.fail(fixture.deliverFails() as never);
      return { ...port, adapter: { ...port.adapter, delivered } };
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
    queueEnv: (
      _held: unknown,
      given: { readonly port?: (runs: unknown) => unknown; readonly billing: unknown },
    ) => {
      fixture.given.push({ port: given.port !== undefined, billing: given.billing });
      // The port built as the queue's world builds it: what it may start recorded.
      given.port?.({ counted: () => Effect.void, takenBack: () => Effect.void });
      // What the test asks to happen while the alarm runs, and whether its run then fails.
      const during = fixture.during;
      const afterRan = fixture.afterRan;
      const env =
        afterRan === undefined
          ? actual.doorEnv
          : Layer.effectDiscard(Effect.addFinalizer(() => Effect.orDie(afterRan))).pipe(
              Layer.provideMerge(actual.doorEnv),
            );
      if (during === undefined) return env;
      return Layer.effectDiscard(
        Effect.andThen(during, Effect.die(new Error("the alarm's run failed"))),
      ).pipe(Layer.provideMerge(env));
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
      const stored = Context.get(context, Store.RepoStore);
      const store: Store.RepoStore["Service"] = {
        ...stored,
        meta: (key) =>
          Effect.suspend(() =>
            fixture.metaDies?.(key) === true
              ? Effect.die(new Error("the read died"))
              : stored.meta(key),
          ),
      };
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
            fixture.setFails?.(at) === true
              ? Effect.die(new Error("the alarm could not be set"))
              : Effect.sync(() => {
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
      expect(fixture.starts).toEqual([true]);
    }),
  );

  it.effect(
    "gives it the port starting no job where the switch is off or unset, the runners bound",
    () =>
      Effect.gen(function* () {
        for (const o of [
          { sandbox: "false", runners: true },
          { runners: true },
          { sandbox: "TRUE", runners: true },
        ]) {
          expect((yield* alarmWith(o)).map((g) => g.port)).toEqual([true]);
          expect(fixture.starts).toEqual([false]);
        }
      }),
  );

  it.effect("gives it none where the runners are unbound", () =>
    Effect.gen(function* () {
      expect((yield* alarmWith({ sandbox: "true", runners: false })).map((g) => g.port)).toEqual([
        false,
      ]);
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
          const r = yield* reviews.startReview(
            1 as never,
            head,
            "main",
            Option.none(),
            Option.none(),
            0,
          );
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

  it.effect(
    "keeps GitHub's rate limit a delivery met, unacked; nothing earlier; and takes it once the limit lifts",
    () =>
      Effect.gen(function* () {
        fixture.told = "delivered";
        fixture.deliverFails = () => new GitHubRateLimited({ until: DateTime.makeUnsafe(600_000) });
        yield* objectWith({ sandbox: "false", runners: true }, (obj) =>
          Effect.gen(function* () {
            const store = (fixture.store as { store: Store.RepoStore["Service"] }).store;
            const met = yield* Effect.exit(obj.notice(NOTICE));
            expect(met._tag).toBe("Failure");
            expect(fixture.asked).toEqual(["result 1"]);
            expect(Option.getOrUndefined(yield* store.meta("rate_limit_until"))).toBe("600000");
            // The alarm's steps wait it out: none brings the alarm before it.
            yield* obj.alarm();
            expect(fixture.alarm ?? 600_000).toBeGreaterThanOrEqual(600_000);
            // Lifted, delivered again: taken and acked.
            fixture.deliverFails = undefined;
            yield* TestClock.setTime(600_000);
            expect(yield* obj.notice(NOTICE)).toBe("acked");
          }),
        );
        fixture.told = "gone";
      }),
  );

  it.effect("keeps a delivery's limit under its ceiling from the clock as it is", () =>
    Effect.gen(function* () {
      const day = 86_400_000;
      fixture.told = "delivered";
      fixture.deliverFails = () =>
        new GitHubRateLimited({ until: DateTime.makeUnsafe(10 * day + 600_000) });
      yield* objectWith({ sandbox: "false", runners: true }, (obj) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(10 * day);
          const store = (fixture.store as { store: Store.RepoStore["Service"] }).store;
          yield* Effect.exit(obj.notice(NOTICE));
          expect(Option.getOrUndefined(yield* store.meta("rate_limit_until"))).toBe(
            String(10 * day + 600_000),
          );
        }),
      );
      fixture.deliverFails = undefined;
      fixture.told = "gone";
    }),
  );

  it.effect("keeps no limit for a delivery that failed otherwise", () =>
    Effect.gen(function* () {
      fixture.told = "delivered";
      fixture.deliverFails = () => new Error("the store is busy");
      yield* objectWith({ sandbox: "false", runners: true }, (obj) =>
        Effect.gen(function* () {
          const store = (fixture.store as { store: Store.RepoStore["Service"] }).store;
          expect((yield* Effect.exit(obj.notice(NOTICE)))._tag).toBe("Failure");
          expect(Option.getOrUndefined(yield* store.meta("rate_limit_until"))).toBeUndefined();
        }),
      );
      fixture.deliverFails = undefined;
      fixture.told = "gone";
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
            "main",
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

describe("the review's wake in a repository's alarm", () => {
  const ALARMED = { sandbox: "false", runners: false } as const;
  type Obj = {
    readonly alarm: () => Effect.Effect<void>;
    readonly deliver: (m: unknown) => Effect.Effect<unknown, unknown>;
    readonly start: (repoId: number, delayMs: number) => Effect.Effect<unknown, unknown>;
  };
  /** Every `meta` row, by key. */
  const meta = Effect.suspend(() =>
    Effect.map(
      (fixture.sql as SqlClient.SqlClient).unsafe<{ key: string; value: string }>(
        "SELECT key, value FROM meta ORDER BY key",
      ),
      (rows) => Object.fromEntries(rows.map((r) => [r.key, r.value])),
    ),
  );
  /** The queue woken, and held by GitHub's rate limit until a minute on: its next time, 60 000. */
  const queueNext = (obj: Obj) =>
    Effect.gen(function* () {
      yield* (fixture.store as { store: Store.RepoStore["Service"] }).store.setMeta(
        "rate_limit_until",
        "60000",
      );
      yield* Effect.orDie(obj.deliver(Schema.encodeSync(DoorMessage)(QUIET)));
    });
  /** A wake answering `wake`'s time, no limit met. */
  const given = (wake: (repoId: number) => Effect.Effect<Option.Option<number>, unknown>) =>
    answering((id) => Effect.map(wake(id), (next) => ({ next, limitedUntil: Option.none() })));
  const answering = (wake: (repoId: number) => Effect.Effect<ReviewWakeAnswer, unknown>) =>
    Effect.provideService(ReviewWake, { wake: Option.some(wake) });
  /**
   * One alarm at 1 000, `around` the object's alarm: the alarm set, the sets made, `meta` after.
   * The queue's limit is `lifted` to that once its steps ran (null: it holds), so the review's
   * wake runs after them.
   */
  const alarmed = (
    around: (alarm: Effect.Effect<void>, obj: Obj) => Effect.Effect<void>,
    seeded: Effect.Effect<void, unknown> = Effect.void,
    lifted: string | null = "0",
    queued = true,
  ) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      fixture.alarm = null;
      return yield* objectWith(ALARMED, (obj: Obj) =>
        Effect.gen(function* () {
          if (queued) yield* queueNext(obj);
          else
            yield* (fixture.store as { store: Store.RepoStore["Service"] }).store.setMeta(
              "rate_limit_until",
              "60000",
            );
          yield* Effect.orDie(seeded);
          const before = yield* meta;
          fixture.sets = [];
          if (lifted !== null)
            fixture.afterRan = (
              fixture.store as { store: Store.RepoStore["Service"] }
            ).store.setMeta("rate_limit_until", lifted);
          yield* around(obj.alarm(), obj);
          fixture.afterRan = undefined;
          return { at: fixture.alarm, sets: fixture.sets, before, after: yield* meta };
        }),
      );
    });
  /** The `meta` rows an alarm changed, but the limit the harness lifts. */
  const changed = (r: { before: Record<string, string>; after: Record<string, string> }) =>
    Object.keys({ ...r.before, ...r.after }).filter(
      (k) => k !== "rate_limit_until" && r.before[k] !== r.after[k],
    );

  it.effect("off by default: the alarm the queue's alone, and no row written for the review", () =>
    Effect.gen(function* () {
      // A count left from a wake that ran before is not the seam's to touch while it is off.
      const r = yield* alarmed(
        (alarm) => alarm,
        Effect.suspend(() =>
          (fixture.store as { store: Store.RepoStore["Service"] }).store.setMeta(
            REVIEW_FAILING,
            JSON.stringify({ since: 1, count: 3 }),
          ),
        ),
      );
      // The delivery set the queue's minute before the alarm; the alarm leaves it as it is.
      expect([r.at, r.sets]).toEqual([60_000, []]);
      // Held by the rate limit, the queue writes no row; with the seam off, nor does the review.
      expect(changed(r)).toEqual([]);
      expect(JSON.parse(r.after[REVIEW_FAILING] ?? "")).toEqual({ since: 1, count: 3 });
    }),
  );

  it.effect(
    "its time joins the queue's: the earlier stands, none leaves the queue's, at once floored",
    () =>
      Effect.gen(function* () {
        const asked: Array<number> = [];
        const at = (next: Option.Option<number>) =>
          alarmed((alarm) =>
            given((repoId) =>
              Effect.sync(() => {
                asked.push(repoId);
                return next;
              }),
            )(alarm),
          );
        const first = yield* at(Option.some(30_000));
        expect(first.at).toBe(30_000);
        // A clean wake with no count kept writes none.
        expect(first.after[REVIEW_FAILING]).toBeUndefined();
        expect(changed(first)).toEqual([]);
        const later = yield* at(Option.some(90_000));
        // Later than the queue's: the queue's stands, and no alarm is set at all.
        expect([later.at, later.sets]).toEqual([60_000, []]);
        expect((yield* at(Option.none())).at).toBe(60_000);
        // At once: floored as the queue's is.
        expect((yield* at(Option.some(0))).at).toBe(1_000 + ALARM_FLOOR_MS);
        expect(asked).toEqual([42, 42, 42, 42]);
      }),
  );

  for (const [label, wake] of [
    ["fails", () => Effect.fail(new Error("the store is busy"))],
    ["dies", () => Effect.die(new Error("a defect"))],
    ["is interrupted", () => Effect.interrupt],
  ] as const)
    it.effect(
      `${label}: counted and retried on its own, the queue's outcome and time as they were`,
      () =>
        Effect.gen(function* () {
          const logs: Array<string> = [];
          const logged = Logger.layer([
            Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
          ]);
          const r = yield* alarmed((alarm) => given(wake)(alarm).pipe(Effect.provide(logged)));
          // The queue's minute is sooner than the review's first retry, a minute after 1 000.
          expect(r.at).toBe(60_000);
          expect(changed(r)).toEqual([REVIEW_FAILING]);
          expect(JSON.parse(r.after[REVIEW_FAILING] ?? "")).toEqual({ since: 1_000, count: 1 });
          expect(r.after["queue.failing"]).toBeUndefined();
          expect(logs.filter((l) => l.includes("a repo's review wake failed"))).toHaveLength(1);
          const line = logs.find((l) => l.includes("a repo's review wake failed")) ?? "";
          expect(line).toContain("repoId=42");
          expect(line).toContain("since=1000");
          expect(line).toContain("count=1");
          if (label === "fails") expect(line).toContain("the store is busy");
          if (label === "dies") expect(line).toContain("a defect");
        }),
    );

  it.effect("past its time: counted as failed, the queue's time as it was", () =>
    Effect.gen(function* () {
      const r = yield* alarmed((alarm) =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const fiber = yield* Effect.forkChild(
            given(() => Effect.andThen(Deferred.succeed(started, undefined), Effect.never))(alarm),
          );
          yield* Deferred.await(started);
          yield* TestClock.adjust(REVIEW_WALL_MS + 1);
          yield* Fiber.join(fiber);
        }),
      );
      // The queue's alarm, kept as it was pending before the alarm ran, stands though the wake
      // ran past it: no alarm is set.
      expect([r.at, r.sets]).toEqual([60_000, []]);
      expect(JSON.parse(r.after[REVIEW_FAILING] ?? "").count).toBe(1);
    }),
  );

  /** One alarm whose wake sleeps `ms` of the test's clock, then answers `next`. */
  const slowWake =
    (ms: number, next: number, meanwhile: (obj: Obj) => Effect.Effect<unknown, unknown>) =>
    (alarm: Effect.Effect<void>, obj: Obj) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          given(() =>
            Effect.gen(function* () {
              yield* Effect.orDie(meanwhile(obj));
              yield* Deferred.succeed(started, undefined);
              yield* Effect.sleep(ms);
              return Option.some(next);
            }),
          )(alarm),
        );
        yield* Deferred.await(started);
        yield* TestClock.adjust(ms);
        yield* Fiber.join(fiber);
      });

  it.effect("a wake past the alarm the queue's commit set: that alarm stands", () =>
    Effect.gen(function* () {
      const r = yield* alarmed(
        slowWake(70_000, 150_000, () => Effect.void),
        // No alarm pending as it fires: the queue's commit sets its minute itself.
        Effect.sync(() => {
          fixture.alarm = null;
        }),
      );
      expect([r.at, r.sets]).toEqual([60_000, [60_000]]);
    }),
  );

  it.effect("a wake past an alarm set meanwhile: that alarm stands", () =>
    Effect.gen(function* () {
      const r = yield* alarmed(
        // A start while the wake runs sets the alarm at 80 000, and the wake runs past it.
        slowWake(90_000, 150_000, (obj) => obj.start(42, 79_000)),
        Effect.void,
        "0",
        false,
      );
      expect([r.at, r.sets]).toEqual([80_000, [80_000]]);
    }),
  );

  it.effect("its count goes on while it fails and goes with the first wake that answers", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      fixture.alarm = null;
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      const rows = yield* objectWith(ALARMED, (obj: Obj) =>
        Effect.gen(function* () {
          const failing = given(() => Effect.fail(new Error("busy")));
          // Each alarm as the platform fires it: the one it held is gone.
          const fired = (a: Effect.Effect<void>) =>
            Effect.andThen(
              Effect.sync(() => {
                fixture.alarm = null;
              }),
              a,
            );
          const at: Array<number | null> = [];
          for (let i = 0; i < FAILING_AFTER; i++) {
            yield* fired(failing(obj.alarm()).pipe(Effect.provide(logged)));
            at.push(fixture.alarm);
          }
          const failed = (yield* meta)[REVIEW_FAILING];
          yield* fired(given(() => Effect.succeed(Option.none()))(obj.alarm()));
          return { at, failed, after: (yield* meta)[REVIEW_FAILING] };
        }),
      );
      // The queue has no time of its own: the review's retry is the alarm, backed off.
      expect(rows.at).toEqual([
        1_000 + RETRY_FIRST_MS,
        1_000 + 2 * RETRY_FIRST_MS,
        1_000 + 4 * RETRY_FIRST_MS,
      ]);
      expect(JSON.parse(rows.failed ?? "")).toEqual({ since: 1_000, count: FAILING_AFTER });
      expect(rows.after).toBe("");
      // Said as the queue's failures are: a warning, then that it keeps failing, as errors.
      const said = logs.filter((l) => l.includes("a repo's review wake"));
      expect(said.map((l) => l.match(/level=(\w+)/)?.[1])).toEqual(["WARN", "WARN", "ERROR"]);
      expect(said[FAILING_AFTER - 1]).toContain("a repo's review wake keeps failing");
      expect(said[FAILING_AFTER - 1]).toContain(`count=${FAILING_AFTER}`);
    }),
  );

  it.effect("held while the queue's limit is ahead: not run, its count as it was", () =>
    Effect.gen(function* () {
      let woke = 0;
      const r = yield* alarmed(
        (alarm) =>
          given(() =>
            Effect.sync(() => {
              woke++;
              return Option.some(5_000);
            }),
          )(alarm),
        Effect.suspend(() =>
          (fixture.store as { store: Store.RepoStore["Service"] }).store.setMeta(
            REVIEW_FAILING,
            JSON.stringify({ since: 1, count: 3 }),
          ),
        ),
        null,
      );
      expect(woke).toBe(0);
      expect(r.at).toBe(60_000);
      expect(changed(r)).toEqual([]);
    }),
  );

  it.effect("keeps a limit the wake met for the queue, the latest heard of", () =>
    Effect.gen(function* () {
      const met = (until: number) =>
        alarmed(
          (alarm) =>
            answering(() =>
              Effect.succeed({ next: Option.some(until), limitedUntil: Option.some(until) }),
            )(alarm),
          Effect.void,
          "500",
        );
      const later = yield* met(90_000);
      expect(later.after.rate_limit_until).toBe("90000");
      // Its own time, later than the queue's, leaves the queue's minute the alarm.
      expect(later.at).toBe(60_000);
      // Older than the one the queue keeps: that one stands.
      expect((yield* met(300)).after.rate_limit_until).toBe("500");
    }),
  );

  it.effect("held, with no time of the queue's own: the alarm is when the limit lifts", () =>
    Effect.gen(function* () {
      const r = yield* alarmed(
        (alarm) => given(() => Effect.succeed(Option.some(5_000)))(alarm),
        Effect.void,
        null,
        false,
      );
      expect(r.at).toBe(60_000);
    }),
  );

  it.effect("an answer that is not a time is the wake failing: the queue's commit stands", () =>
    Effect.gen(function* () {
      const QUEUE_FAILING = JSON.stringify({ since: 500, count: 1, failure: "unrecorded" });
      const seedFailing = Effect.suspend(() =>
        (fixture.store as { store: Store.RepoStore["Service"] }).store.setMeta(
          "queue.failing",
          QUEUE_FAILING,
        ),
      );
      for (const answer of [
        { next: Option.some(Number.NaN), limitedUntil: Option.none() },
        { next: Option.some(Number.POSITIVE_INFINITY), limitedUntil: Option.none() },
        { next: Option.some(MAX_TIME_MS + 1), limitedUntil: Option.none() },
        { next: Option.none(), limitedUntil: Option.some(Number.POSITIVE_INFINITY) },
      ]) {
        const logs: Array<string> = [];
        const logged = Logger.layer([
          Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l))),
        ]);
        const r = yield* alarmed(
          (alarm) => answering(() => Effect.succeed(answer))(alarm).pipe(Effect.provide(logged)),
          seedFailing,
          "500",
        );
        const label = JSON.stringify(answer, (_k, v) => (typeof v === "number" ? String(v) : v));
        // The queue ran clean: its count cleared, its minute the alarm, as without the wake.
        expect(r.after["queue.failing"], label).toBe("");
        expect(r.at, label).toBe(60_000);
        expect(r.after.rate_limit_until, label).toBe("500");
        expect(JSON.parse(r.after[REVIEW_FAILING] ?? "").count, label).toBe(1);
        expect(
          logs.filter((l) => l.includes("a repo's review wake failed")),
          label,
        ).toHaveLength(1);
      }
      // With no time of the queue's own, a next time that is not one sets no alarm at it.
      const alone = yield* alarmed(
        (alarm) =>
          answering(() =>
            Effect.succeed({
              next: Option.some(Number.POSITIVE_INFINITY),
              limitedUntil: Option.none(),
            }),
          )(alarm),
        Effect.void,
        "0",
        false,
      );
      expect(alone.at).toBe(1_000 + RETRY_FIRST_MS);
    }),
  );

  it.effect(
    "a limit kept for the queue: a day ahead at most, over a stored one that is not a time",
    () =>
      Effect.gen(function* () {
        const met = (until: number, stored: string) =>
          alarmed(
            (alarm) =>
              answering(() =>
                Effect.succeed({ next: Option.none(), limitedUntil: Option.some(until) }),
              )(alarm),
            Effect.void,
            stored,
          );
        const DAY = MAX_RATE_LIMIT_SECS * 1000;
        expect((yield* met(1_000 + 10 * DAY, "500")).after.rate_limit_until).toBe(
          String(1_000 + DAY),
        );
        // Read back as no limit: the wake runs, and its limit is kept.
        for (const stored of ["not a number", "Infinity", "1e300"])
          expect((yield* met(90_000, stored)).after.rate_limit_until, stored).toBe("90000");
      }),
  );

  it.effect("the repo's id unreadable for its log line fails nothing", () =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      const r = yield* alarmed((alarm) =>
        given(() =>
          // Once the wake has read it, the repo's id read dies.
          Effect.andThen(
            Effect.sync(() => {
              fixture.metaDies = (key) => key === "door.repo_id";
            }),
            Effect.fail(new Error("busy")),
          ),
        )(alarm).pipe(Effect.provide(logged)),
      );
      fixture.metaDies = undefined;
      expect(r.at).toBe(60_000);
      expect(JSON.parse(r.after[REVIEW_FAILING] ?? "").count).toBe(1);
      const line = logs.find((l) => l.includes("a repo's review wake failed")) ?? "";
      expect(line).not.toContain("repoId=42");
      expect(line).toContain("count=1");
    }),
  );

  /** A logger that throws on each line `throws` says of, and keeps every other line. */
  const throwing = (logs: Array<string>, throws: (line: string) => boolean) =>
    Logger.layer([
      Logger.make((l) => {
        const line = Logger.formatLogFmt.log(l);
        if (throws(line)) throw new Error("the logger failed");
        logs.push(line);
      }),
    ]);

  it.effect(
    "a line of the review's step that throws fails nothing: the step is said given up",
    () =>
      Effect.gen(function* () {
        const logs: Array<string> = [];
        const r = yield* alarmed((alarm) =>
          given(() => Effect.fail(new Error("busy")))(alarm).pipe(
            Effect.provide(throwing(logs, (l) => l.includes("a repo's review wake failed"))),
          ),
        );
        // The queue's commit stands, the review's too, and the alarm did not fail.
        expect(r.at).toBe(60_000);
        expect(JSON.parse(r.after[REVIEW_FAILING] ?? "").count).toBe(1);
        const given_ = logs.filter((l) => l.includes("a repo's review wake could not be kept"));
        expect(given_).toHaveLength(1);
        expect(given_[0]).toContain("level=WARN");
      }),
  );

  it.effect("a logger that throws on every line of the review's step fails no alarm", () =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const r = yield* alarmed((alarm) =>
        given(() => Effect.fail(new Error("busy")))(alarm).pipe(
          Effect.provide(throwing(logs, (l) => l.includes("a repo's review wake"))),
        ),
      );
      expect(r.at).toBe(60_000);
      expect(JSON.parse(r.after[REVIEW_FAILING] ?? "").count).toBe(1);
    }),
  );

  it.effect(
    "the firing alarm's own pending, and the queue wanting none: the review's time, short or slow",
    () =>
      Effect.gen(function* () {
        // The alarm that fires is pending at its own time, as it fires.
        const firing = Effect.sync(() => {
          fixture.alarm = 1_000;
        });
        const short = yield* alarmed(
          (alarm) => given(() => Effect.succeed(Option.some(30_000)))(alarm),
          firing,
          "0",
          false,
        );
        expect([short.at, short.sets]).toEqual([30_000, [30_000]]);
        const slow = yield* alarmed(
          slowWake(70_000, 150_000, () => Effect.void),
          firing,
          "0",
          false,
        );
        expect([slow.at, slow.sets]).toEqual([150_000, [150_000]]);
      }),
  );

  it.effect("its own commit failing leaves the queue's as it set it", () =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const logged = Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]);
      fixture.setFails = (at) => at === 30_000;
      const r = yield* alarmed(
        (alarm) =>
          given(() => Effect.succeed(Option.some(30_000)))(alarm).pipe(Effect.provide(logged)),
        Effect.suspend(() =>
          Effect.andThen(
            (fixture.store as { store: Store.RepoStore["Service"] }).store.setMeta(
              REVIEW_FAILING,
              JSON.stringify({ since: 1, count: 2 }),
            ),
            (fixture.store as { store: Store.RepoStore["Service"] }).store.setMeta(
              "queue.failing",
              JSON.stringify({ since: 500, count: 1, failure: "unrecorded" }),
            ),
          ),
        ),
      );
      fixture.setFails = undefined;
      // The queue's commit: its count cleared, its minute the alarm.
      expect(r.after["queue.failing"]).toBe("");
      expect(r.at).toBe(60_000);
      // The review's, rolled back whole: its count as it was.
      expect(JSON.parse(r.after[REVIEW_FAILING] ?? "")).toEqual({ since: 1, count: 2 });
      const kept = logs.filter((l) => l.includes("could not keep its alarm"));
      expect(kept).toHaveLength(1);
      expect(kept[0]).toContain("repoId=42");
    }),
  );

  it.effect("runs not where the queue's own run failed: that alarm is the queue's alone", () =>
    Effect.gen(function* () {
      let woke = 0;
      const r = yield* alarmed((alarm) =>
        Effect.gen(function* () {
          fixture.during = Effect.void;
          yield* given(() =>
            Effect.sync(() => {
              woke++;
              return Option.some(30_000);
            }),
          )(alarm);
          fixture.during = undefined;
        }),
      );
      expect(woke).toBe(0);
      // The queue's later wake-up, set before, stands; the review's 30 000 never joins it.
      expect(r.at).toBe(60_000);
    }),
  );
});
