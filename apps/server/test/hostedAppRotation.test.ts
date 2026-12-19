// Exercise the object's client cache across alarms, replacing the platform's bindings only.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import type { GitHub } from "@mergeloop/github";
import * as Store from "@mergeloop/store";
import { SecretRows } from "@mergeloop/vault";
import { Workspaces } from "@mergeloop/workspace";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vitest";
import type { AppNow } from "../src/QueueEnv.ts";

const fixture = vi.hoisted(() => ({
  construct: undefined as unknown,
  store: undefined as unknown,
  sql: undefined as unknown,
  app: undefined as unknown,
  keys: [] as Array<string>,
  alarm: null as number | null,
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
// The runners' object is the Sandbox's, which the mocked platform does not make: none bound.
vi.mock("../src/Runners.ts", async (original) => ({
  ...(await original<typeof import("../src/Runners.ts")>()),
  runnersUnlessDev: Effect.succeed(Option.none()),
}));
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
        return { github: {} as GitHub["Service"], gitData: {} as never };
      }),
    // No external step runs: this test observes the client selected before the steps.
    queueEnv: () => actual.doorEnv,
  };
});

import "../src/RepoQueue.ts";

describe("the App client kept between alarms", () => {
  it.effect("rebuildsTheClientWhenTheSameAppsPrivateKeyRotates", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(
          Layer.mergeAll(Store.layer, Store.QueueStore.layer).pipe(
            Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
          ),
        );
        const store = Context.get(context, Store.RepoStore);
        yield* store.setMeta("door.repo_id", "42");
        fixture.sql = Context.get(context, SqlClient.SqlClient);
        fixture.store = {
          context,
          store,
          alarms: {
            get: Effect.sync(() => fixture.alarm),
            set: (at: number) =>
              Effect.sync(() => {
                fixture.alarm = at;
              }),
          },
        };
        fixture.keys = [];
        fixture.app = {
          creds: { id: 1, pem: Redacted.make("old private key") },
          webhookSecret: true,
        };
        const initialize = fixture.construct as Effect.Effect<
          Effect.Effect<{
            alarm: () => Effect.Effect<void>;
          }>
        >;
        const outer = yield* initialize.pipe(
          Effect.provideService(Cloudflare.DurableObjectState, {} as never),
        );
        const obj = yield* outer;
        yield* obj.alarm();
        fixture.app = {
          creds: { id: 1, pem: Redacted.make("new private key") },
          webhookSecret: true,
        };
        yield* obj.alarm();
        expect(fixture.keys).toEqual(["old private key", "new private key"]);
      }),
    ).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              MERGELOOP_QUEUE: "true",
              MERGELOOP_DEV_ROUTES: "true",
              MERGELOOP_PUBLIC_URL: "http://localhost:8080",
              MERGELOOP_SECRET_KEY: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
            },
          }),
        ),
      ),
    ),
  );
});
