// Run the object's alarm with platform storage and App construction replaced. The choice of
// queue services remains the object's: a configured dev stack must select the HTTP fakes.
import { RepoName } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { Vault } from "@mergeloop/vault";
import { Workspaces } from "@mergeloop/workspace";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { afterEach, expect, it, vi } from "vitest";
import { failingGitHub } from "../src/GitHubMethods.ts";
import type { Given } from "../src/QueueEnv.ts";

const captured = vi.hoisted(() => ({ given: undefined as Given | undefined }));

vi.mock("@alchemy.run/cloudflare", async (original) => {
  const real = await original<typeof import("@alchemy.run/cloudflare")>();
  return {
    ...real,
    DurableObject: () => (_name: string, make: unknown) =>
      // biome-ignore lint/complexity/noStaticOnlyClass: The object extends this platform class.
      class {
        static make = make;
      },
    D1: {
      ...real.D1,
      QueryDatabase: () => Effect.succeed({}),
      QueryDatabaseBinding: Layer.empty,
    },
  };
});
// The runners' object is the Sandbox's, which the mocked platform does not make: none bound.
vi.mock("../src/Runners.ts", async (original) => ({
  ...(await original<typeof import("../src/Runners.ts")>()),
  runnersUnlessDev: Effect.succeed(Option.none()),
}));
vi.mock("@alchemy.run/cloudflare/D1/SQL", () => ({ D1: () => Effect.succeed({}) }));
vi.mock("../src/QueueStore.ts", async (original) => {
  const real = await original<typeof import("../src/QueueStore.ts")>();
  return {
    ...real,
    buildStore: () => {
      const meta = new Map([["door.repo_id", "42"]]);
      return Effect.succeed({
        context: Context.empty(),
        store: {
          meta: (key: string) => Effect.sync(() => Option.fromUndefinedOr(meta.get(key))),
          setMeta: (key: string, value: string) => Effect.sync(() => void meta.set(key, value)),
          transaction: (effect: unknown) => effect,
        },
        alarms: { get: Effect.succeed(null), set: () => Effect.void },
      });
    },
  };
});
vi.mock("../src/Services.ts", () => ({
  storesOn: () =>
    Layer.succeed(Workspaces, {
      liveRepo: () =>
        Effect.succeed(
          Option.some({
            repo: Option.getOrThrow(RepoName.parse("o/r")),
            installationId: 7,
            enabled: Option.some(true),
            suspended: false,
          }),
        ),
    } as unknown as Workspaces["Service"]),
}));
vi.mock("../src/QueueEnv.ts", async (original) => {
  const real = await original<typeof import("../src/QueueEnv.ts")>();
  return {
    ...real,
    // Changed: the App's credentials as `AppNow` holds them, its key `Redacted`, which the
    // object's client cache digests.
    readApp: Effect.succeed({
      creds: { id: 1, pem: (await import("effect/Redacted")).make("test") },
      webhookSecret: true,
    }),
    appClients: () =>
      Effect.succeed({
        github: {
          ...failingGitHub(7, "unexpected real GitHub method"),
          branchSha: () => Effect.succeed("app-sha"),
        },
        gitData: {} as never,
      }),
    queueEnv: (_held: unknown, given: Given) => {
      captured.given = given;
      return Layer.empty;
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  captured.given = undefined;
});

it("selects both forwarded services for an alarm on a configured dev stack", async () => {
  vi.spyOn(Vault, "layerFromKeys").mockReturnValue(Layer.empty as never);
  vi.spyOn(Queue, "layer").mockReturnValue(
    Layer.succeed(Queue, {
      runDue: Effect.succeed([]),
      nextAlarm: Effect.succeed(Option.none()),
    } as unknown as Queue["Service"]),
  );
  const { default: RepoQueue } = await import("../src/RepoQueue.ts");
  const { DurableObjectState } = await import("@alchemy.run/cloudflare");
  const requests: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ ok: "fake-sha" }), {
      headers: { "content-type": "application/json" },
    });
  });
  const make = (
    RepoQueue as unknown as {
      make: Effect.Effect<Effect.Effect<{ alarm: () => Effect.Effect<void> }>>;
    }
  ).make;
  await Effect.runPromise(
    Effect.gen(function* () {
      const object = yield* yield* make;
      yield* object.alarm();
      expect(captured.given).toBeDefined();
      const given = captured.given;
      if (given === undefined) throw new Error("the alarm did not build its queue");
      const sha = yield* given.github.branchSha(Option.getOrThrow(RepoName.parse("o/r")), "main");
      expect.soft(sha).toBe("fake-sha");
      expect.soft(given.sandbox).toBeDefined();
      if (given.sandbox !== undefined) yield* given.sandbox.start({ id: "j1" } as never);
      expect(requests.map((r) => r.url)).toEqual(["http://fakes.test/", "http://fakes.test/"]);
      expect(requests.map((r) => r.body)).toMatchObject([
        { seam: "github", method: "branchSha" },
        { seam: "sandbox", method: "start" },
      ]);
    }).pipe(
      Effect.provideService(DurableObjectState, {} as never),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              MERGELOOP_DEV_ROUTES: "true",
              MERGELOOP_QUEUE: "true",
              MERGELOOP_DEV_SEAMS: "http://fakes.test/",
              MERGELOOP_PUBLIC_URL: "http://localhost:8080",
              MERGELOOP_SECRET_KEY: "ZGV2LW9ubHktbWVyZ2Vsb29wLW1hc3Rlci1rZXkhISE=",
            },
          }),
        ),
      ),
      Effect.scoped,
    ),
  );
}, 30_000);
