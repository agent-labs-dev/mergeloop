// The stack (`alchemy.run.ts`'s own body), as Alchemy plans it over providers kept in memory (no
// network, no Docker): its two Workers, the Sandbox with no address of its own, its two bindings
// and the resources it binds, the slots' cron, and both Containers as declared; a dev stack's
// Sandbox, none.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { ContainerPlatform } from "@alchemy.run/cloudflare/Containers/ContainerPlatform";
import { DurableObjectApplication } from "@alchemy.run/cloudflare/Containers/DurableObjectApplication";
import { describe, expect, it } from "@effect/vitest";
import * as Alchemy from "alchemy";
import * as Command from "alchemy/Command";
import * as Output from "alchemy/Output";
import * as Plan from "alchemy/Plan";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import { StackContext } from "alchemy/StackContext";
import { Stage } from "alchemy/Stage";
import { inMemoryState } from "alchemy/State/InMemoryState";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { STACK } from "../../../alchemy.run.ts";
import { CPU_MS as API_CPU_MS } from "../src/Api.ts";
import { DEV_ROUTES } from "../src/DevRoutes.ts";
import { JOBBOX, PUBLISHER } from "../src/Images.ts";
import { NOTICE_RETRIES, NOTICE_RETRY_DELAY } from "../src/Notices.ts";
import { REVIEW_SWITCH, SANDBOX_SWITCH } from "../src/Runners.ts";
import { COMPATIBILITY_DATE, CPU_MS, SLOTS_CRON } from "../src/Sandbox.ts";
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
  stub(Command.Build, { outdir: "dist", hash: "h" }),
  stub(Cloudflare.Queues.Consumer, { consumerId: "c", queueId: "q", scriptName: "w" }),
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
 * The stack's body registered, and planned over `PROVIDERS`. The Cloudflare providers its type
 * asks for are what `PROVIDERS` stands in for.
 */
const planned = (dev: boolean, set: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const stack = { name: "MergeLoop", stage: "prod", bindings: {}, resources: {}, actions: {} };
    const within = <A, E, R>(e: Effect.Effect<A, E, R>) =>
      e.pipe(
        Effect.provideService(Stage, "prod"),
        Effect.provideService(Alchemy.AlchemyContext, { dev, dotAlchemy: "/nonexistent" } as never),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              ALCHEMY_PHASE: "plan",
              [SECRET_KEY]: KEY,
              MERGELOOP_PUBLIC_URL: "https://mergeloop.example.com",
              ...set,
            }),
          ),
        ),
        Effect.scoped,
      );
    yield* within(STACK.pipe(Effect.provideService(StackContext, stack as never)));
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
        "Api",
        "Api/JobResultsConsumer",
        "Dashboard",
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

  it.effect("is one of the stack's two Workers, and the Api alone has an address", () =>
    Effect.gen(function* () {
      const { registered, plan } = yield* planned(false);
      const workers = Object.entries(registered.resources)
        .filter(([, r]) => r.Type === "Cloudflare.Worker")
        .map(([id]) => id);
      expect(workers.sort()).toEqual(["Api", "Sandbox"]);
      for (const id of workers) {
        const props = plan.resources[id]?.props ?? {};
        for (const address of ["routes", "domain", "domains", "previews"])
          expect(props, `${id} ${address}`).not.toHaveProperty(address);
      }
      // Each computes as long as the platform lets one invocation: the Api's repo objects run
      // their alarms under it.
      expect(plan.resources.Api?.props.limits).toEqual({ cpuMs: API_CPU_MS });
      expect(API_CPU_MS).toBe(300_000);
      // The Api keeps the platform's own address; the Sandbox has none.
      expect(plan.resources.Api?.props).not.toHaveProperty("workersDev");
      expect(plan.resources.Sandbox?.props.workersDev).toBe(false);
    }),
  );

  it.effect("is not in a dev stack", () =>
    Effect.gen(function* () {
      const { registered, plan } = yield* planned(true);
      expect(Object.keys(registered.resources).sort()).toEqual(["Api", "Database"]);
      expect(Object.keys(plan.resources).sort()).toEqual(["Api", "Database"]);
    }),
  );
});

describe("the Api's reach of the runners, planned", () => {
  /** The Api's planned binding `sid`'s items. */
  const itemsOf = (plan: Planned, sid: string) =>
    (plan.resources.Api?.bindings.find((b) => b.sid === sid)?.data?.bindings ?? []) as Array<
      Record<string, unknown>
    >;

  it.effect("binds the Sandbox's runners by its script name, hosting none of its own", () =>
    Effect.gen(function* () {
      const { plan } = yield* planned(false);
      const [runners, ...more] = itemsOf(plan, "JobRunner");
      expect(more).toEqual([]);
      expect(runners?.type).toBe("durable_object_namespace");
      expect(runners?.className).toBe("JobRunner");
      // The Sandbox's own script, as it is planned: never the Api's.
      expect(Output.isOutput(runners?.scriptName)).toBe(true);
      expect(
        Object.values(Output.upstreamAny(runners?.scriptName)).map(
          (r) => (r as { FQN: string }).FQN,
        ),
      ).toEqual(["Sandbox"]);
      expect(Object.keys(plan.resources.Api?.props.exports ?? {})).not.toContain("JobRunner");
    }),
  );

  it.effect("binds no runners in a dev stack", () =>
    Effect.gen(function* () {
      const { plan } = yield* planned(true);
      expect(itemsOf(plan, "JobRunner")).toEqual([]);
    }),
  );

  it.effect("binds the review's switch off, unless the deployer set it on, and never in dev", () =>
    Effect.gen(function* () {
      const off = { type: "plain_text", name: REVIEW_SWITCH, text: "false" };
      const on = { type: "plain_text", name: REVIEW_SWITCH, text: "true" };
      expect(itemsOf((yield* planned(false)).plan, REVIEW_SWITCH)).toEqual([off]);
      for (const value of ["TRUE", "1", "yes", "", "true "])
        expect(
          itemsOf((yield* planned(false, { [REVIEW_SWITCH]: value })).plan, REVIEW_SWITCH),
          JSON.stringify(value),
        ).toEqual([off]);
      expect(
        itemsOf((yield* planned(false, { [REVIEW_SWITCH]: "true" })).plan, REVIEW_SWITCH),
      ).toEqual([on]);
      expect(
        itemsOf((yield* planned(true, { [REVIEW_SWITCH]: "true" })).plan, REVIEW_SWITCH),
      ).toEqual([off]);
    }),
  );

  it.effect("binds the sandbox's switch off, unless the deployer set it on, and never in dev", () =>
    Effect.gen(function* () {
      const off = { type: "plain_text", name: SANDBOX_SWITCH, text: "false" };
      const on = { type: "plain_text", name: SANDBOX_SWITCH, text: "true" };
      expect(itemsOf((yield* planned(false)).plan, SANDBOX_SWITCH)).toEqual([off]);
      for (const value of ["TRUE", "1", "yes", "", "true "])
        expect(
          itemsOf((yield* planned(false, { [SANDBOX_SWITCH]: value })).plan, SANDBOX_SWITCH),
          JSON.stringify(value),
        ).toEqual([off]);
      expect(
        itemsOf((yield* planned(false, { [SANDBOX_SWITCH]: "true" })).plan, SANDBOX_SWITCH),
      ).toEqual([on]);
      expect(
        itemsOf((yield* planned(true, { [SANDBOX_SWITCH]: "true" })).plan, SANDBOX_SWITCH),
      ).toEqual([off]);
    }),
  );
});

describe("the runners' notices, planned", () => {
  const upstream = (value: unknown) =>
    Object.values(Output.upstreamAny(value)).map((r) => (r as { FQN: string }).FQN);

  it.effect("are consumed by the Api from the runners' queue, retried, with no dead letters", () =>
    Effect.gen(function* () {
      const { plan } = yield* planned(false);
      const consumer = plan.resources["Api/JobResultsConsumer"]?.props ?? {};
      expect(upstream(consumer.queueId)).toEqual(["JobResults"]);
      expect(upstream(consumer.scriptName)).toEqual(["Api"]);
      expect(consumer.settings).toEqual({
        maxRetries: NOTICE_RETRIES,
        retryDelay: Duration.toSeconds(NOTICE_RETRY_DELAY),
      });
      // Five tries a minute apart: an object's outage of minutes outlasted, the runner's next
      // telling past that.
      expect(consumer.settings).toEqual({ maxRetries: 5, retryDelay: 60 });
      expect(consumer.deadLetterQueue).toBeUndefined();
    }),
  );

  it.effect("are not consumed in a dev stack, which has no runners' queue", () =>
    Effect.gen(function* () {
      const { plan } = yield* planned(true);
      expect(plan.resources).not.toHaveProperty("Api/JobResultsConsumer");
      expect(plan.resources).not.toHaveProperty("JobResults");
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
