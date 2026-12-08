import { describe, expect, it } from "@effect/vitest";
import { MergeLoopApi } from "@mergeloop/api";
import * as Effect from "effect/Effect";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApiTest from "effect/http-api/HttpApiTest";
import * as Layer from "effect/Layer";
import pkg from "../package.json" with { type: "json" };
import { Handlers } from "../src/Http.ts";
import { RepoQueues } from "../src/RepoQueues.ts";
import { Workspaces } from "../src/Workspaces.ts";

// The handlers over in-memory services: no Worker, no D1, no Durable Object.
const TestLive = Handlers.pipe(
  Layer.provide([Workspaces.layerMemory(3), RepoQueues.layerMemory]),
  Layer.merge(HttpServer.layerServices),
);

const client = HttpApiTest.groups(MergeLoopApi, ["system", "v1", "dev"]);

describe("handlers", () => {
  it.effect("health reports the version and the workspace count", () =>
    Effect.gen(function* () {
      const api = yield* client;
      const health = yield* api.system.health();
      expect(health.version).toBe(pkg.version);
      expect(health.workspaces).toBe(3);
    }).pipe(Effect.provide(TestLive)),
  );

  it.effect("a pull MergeLoop has no state for is not found", () =>
    Effect.gen(function* () {
      const api = yield* client;
      const error = yield* api.v1
        .pull({ params: { owner: "o", name: "r", number: 7 } })
        .pipe(Effect.flip);
      expect(error._tag).toBe("NotFound");
    }).pipe(Effect.provide(TestLive)),
  );

  it.effect("wake records the time on the repo's own queue", () =>
    Effect.gen(function* () {
      const api = yield* client;
      const params = { installation: 42, owner: "o", name: "r" };
      const before = yield* api.dev.queue({ params });
      expect(before).toMatchObject({ key: "42/o/r", woke_at: null, alarm_at: null, ticks: 0 });

      const woken = yield* api.dev.wake({ params });
      expect(woken.woke_at).toBeTypeOf("number");
      expect(woken.alarm_at).toBeGreaterThan(woken.woke_at ?? 0);

      const other = yield* api.dev.queue({ params: { ...params, installation: 43 } });
      expect(other.woke_at).toBeNull();
    }).pipe(Effect.provide(TestLive)),
  );
});
