// The stack's Sandbox, as Alchemy plans it over providers kept in memory (no network, no Docker):
// a deploy's Worker with no address of its own, its two bindings and the resources it binds, the
// slots' cron, and both Containers as declared; a dev stack's, none.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { ContainerPlatform } from "@alchemy.run/cloudflare/Containers/ContainerPlatform";
import { DurableObjectApplication } from "@alchemy.run/cloudflare/Containers/DurableObjectApplication";
import { describe, expect, it } from "@effect/vitest";
import * as Alchemy from "alchemy";
import * as Plan from "alchemy/Plan";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { StackContext } from "alchemy/StackContext";
import { Stage } from "alchemy/Stage";
import { inMemoryState } from "alchemy/State/InMemoryState";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DEV_ROUTES } from "../src/DevRoutes.ts";
import { JOBBOX, PUBLISHER } from "../src/Images.ts";
import { COMPATIBILITY_DATE, CPU_MS, SLOTS_CRON, sandboxUnlessDev } from "../src/Sandbox.ts";
import { SECRET_KEY } from "../src/Secrets.ts";

const KEY = "ZmFrZS10ZXN0LWtleS1mYWtlLXRlc3Qta2V5LWZha2U=";

interface Registered {
  readonly bindings: Record<string, ReadonlyArray<{ sid: string; data?: Record<string, unknown> }>>;
  readonly resources: Record<string, { Type: string; Props?: Record<string, unknown> }>;
}

/** A provider that answers every call at once, with `out`. */
const stub = (resource: unknown, out: object) =>
  Provider.succeed(
    resource as never,
    {
      stables: [],
      precreate: () => Effect.succeed(out),
      reconcile: () => Effect.succeed(out),
      delete: () => Effect.void,
    } as never,
  );

const PROVIDERS = Layer.mergeAll(
  stub(Cloudflare.Worker, { workerId: "w", workerName: "w", accountId: "a", urls: [], routes: [] }),
  stub(Cloudflare.D1.Database, { databaseId: "d", databaseName: "d", accountId: "a" }),
  stub(Cloudflare.Queues.Queue, { queueId: "q", queueName: "q", accountId: "a" }),
  stub(ContainerPlatform, { applicationName: "c", accountId: "a" }),
  stub(DurableObjectApplication, { applicationName: "o", accountId: "a", className: "JobRunner" }),
);

interface Planned {
  readonly resources: Record<
    string,
    {
      readonly action: string;
      readonly props: Record<string, unknown>;
      readonly bindings: ReadonlyArray<{ sid: string; data?: Record<string, unknown> }>;
    }
  >;
}

/**
 * `sandboxUnlessDev` registered in a stack of its own, and that stack planned over `PROVIDERS`.
 * The Cloudflare providers its type asks for are what `PROVIDERS` stands in for.
 */
const planned = (dev: boolean) =>
  Effect.gen(function* () {
    const stack = { name: "MergeLoop", stage: "prod", bindings: {}, resources: {}, actions: {} };
    const within = <A, E, R>(e: Effect.Effect<A, E, R>) =>
      e.pipe(
        Effect.provideService(Stage, "prod"),
        Effect.provideService(Alchemy.AlchemyContext, { dev, dotAlchemy: "/nonexistent" } as never),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ ALCHEMY_PHASE: "plan", [SECRET_KEY]: KEY }),
          ),
        ),
        Effect.scoped,
      );
    yield* within(sandboxUnlessDev.pipe(Effect.provideService(StackContext, stack as never)));
    const plan = (yield* within(
      Plan.make(stack as never).pipe(
        Effect.provideService(Stack, { name: "MergeLoop", stage: "prod" } as never),
        Effect.provide(PROVIDERS),
        Effect.provide(inMemoryState()),
      ),
    )) as unknown as Planned;
    return { registered: stack as unknown as Registered, plan };
  }) as unknown as Effect.Effect<{ registered: Registered; plan: Planned }, unknown>;

describe("the stack's Sandbox, planned", () => {
  it.effect("is a Worker with no address of its own, its CPU bound and its date pinned", () =>
    Effect.gen(function* () {
      const { plan } = yield* planned(false);
      expect(Object.keys(plan.resources).sort()).toEqual([
        "Database",
        "JobBox",
        "JobResults",
        "Publisher",
        "Sandbox",
        "Sandbox/JobRunner-Containers",
      ]);
      const sandbox = plan.resources.Sandbox;
      expect(sandbox?.action).toBe("create");
      // The closed set of its props: no routes, domain, preview or other address among them.
      expect(Object.keys(sandbox?.props ?? {}).sort()).toEqual([
        "compatibility",
        "env",
        "exports",
        "limits",
        "main",
        "workersDev",
      ]);
      expect(sandbox?.props.workersDev).toBe(false);
      expect(sandbox?.props.limits).toEqual({ cpuMs: CPU_MS });
      expect(sandbox?.props.compatibility).toEqual({ date: COMPATIBILITY_DATE });
    }),
  );

  it.effect(
    "binds its switch, its key, the database, the queue, both objects, both images and the cron",
    () =>
      Effect.gen(function* () {
        const { plan } = yield* planned(false);
        const bindings = plan.resources.Sandbox?.bindings ?? [];
        expect(bindings.map((b) => b.sid).sort()).toEqual(
          [
            `Cron(${SLOTS_CRON})`,
            "Database",
            "JobResults",
            "JobRunner",
            "JobRunner:JobBox",
            "JobRunner:Publisher",
            "JobSlots",
            "LoginRenewals",
            DEV_ROUTES,
            SECRET_KEY,
          ].sort(),
        );
        const of = (sid: string) => bindings.find((b) => b.sid === sid)?.data;
        expect(of(`Cron(${SLOTS_CRON})`)?.crons).toEqual([SLOTS_CRON]);
        expect(of(DEV_ROUTES)?.bindings).toEqual([
          { type: "plain_text", name: DEV_ROUTES, text: "false" },
        ]);
        const secret = (of(SECRET_KEY)?.bindings ?? []) as Array<{ type: string }>;
        expect(secret.map((b) => b.type)).toEqual(["secret_text"]);
        for (const image of ["JobBox", "Publisher"])
          expect(of(`JobRunner:${image}`)?.containers).toEqual([
            expect.objectContaining({ className: "JobRunner" }),
          ]);
      }),
  );

  it.effect("plans both Containers as they are declared, and nothing beside", () =>
    Effect.gen(function* () {
      const { plan } = yield* planned(false);
      for (const [id, declared] of [
        ["JobBox", JOBBOX],
        ["Publisher", PUBLISHER],
      ] as const) {
        // `isExternal` is Alchemy's own mark of a Container built from a Dockerfile.
        expect(plan.resources[id]?.props).toEqual({ ...declared, isExternal: true });
      }
    }),
  );

  it.effect("is not in a dev stack", () =>
    Effect.gen(function* () {
      const { registered, plan } = yield* planned(true);
      expect(registered.resources).toEqual({});
      expect(plan.resources).toEqual({});
    }),
  );
});

describe("the logins' one writer, planned", () => {
  it.effect("is an object the Sandbox hosts, reached by its own binding alone", () =>
    Effect.gen(function* () {
      const { plan } = yield* planned(false);
      const sandbox = plan.resources.Sandbox;
      const exported = (sandbox?.props.exports ?? {}) as Record<string, { kind?: string }>;
      // The closed set of what the Sandbox exports: its fetch and its three objects, each a
      // Durable Object class, which the deploy gives its SQLite.
      expect(Object.keys(exported).sort()).toEqual(
        ["JobRunner", "JobSlots", "LoginRenewals", "default"].sort(),
      );
      expect(exported.LoginRenewals?.kind).toBe("durableObject");
      const items = (sandbox?.bindings.find((b) => b.sid === "LoginRenewals")?.data?.bindings ??
        []) as Array<Record<string, unknown>>;
      expect(items).toEqual([
        { type: "durable_object_namespace", name: "LoginRenewals", className: "LoginRenewals" },
      ]);
    }),
  );
});
