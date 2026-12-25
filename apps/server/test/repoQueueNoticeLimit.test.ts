// The switch as a repository's object reads it (`RepoQueue.ts`): at each alarm, the runners' port
// is given to the queue only where the switch is on and the runners are bound; a runner's notice
// is taken while the runners are bound, the switch on or off, as the switch stops new starts only.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { type GitHub, GitHubRateLimited } from "@mergeloop/github";
import { Sender } from "@mergeloop/sandbox";
import * as Store from "@mergeloop/store";
import { SecretRows } from "@mergeloop/vault";
import { Projection, Workspaces } from "@mergeloop/workspace";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { MaxOpsBeforeYield } from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vitest";
import {
  delivered,
  output,
  rebaseJob,
  rebaseOf,
} from "../../../packages/requester/test/support.ts";
import type { AppNow } from "../src/QueueEnv.ts";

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

it.effect("overlapping limited notices keep the later limit", () =>
  Effect.gen(function* () {
    fixture.told = "delivered";
    let delivered = 0;
    fixture.deliverFails = () =>
      new GitHubRateLimited({
        until: DateTime.makeUnsafe(delivered++ === 0 ? 600_000 : 300_000),
      });
    yield* objectWith({ sandbox: "false", runners: true }, (obj) =>
      Effect.gen(function* () {
        const store = (fixture.store as { store: Store.RepoStore["Service"] }).store;
        const exits = yield* Effect.all(
          [Effect.exit(obj.notice(NOTICE)), Effect.exit(obj.notice(NOTICE))],
          { concurrency: "unbounded" },
        );
        expect(exits.map((e) => e._tag)).toEqual(["Failure", "Failure"]);
        expect(Option.getOrUndefined(yield* store.meta("rate_limit_until"))).toBe("600000");
      }),
    );
    fixture.deliverFails = undefined;
    fixture.told = "gone";
    // Force cooperative yields so the test exercises overlap without relying on incidental timing.
  }).pipe(Effect.provideService(MaxOpsBeforeYield, 10)),
);
