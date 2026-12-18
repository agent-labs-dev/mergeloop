// Adding the dashboard fallback must preserve the router's implicit HEAD support for GET routes.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { Limiter, ROUTER_CONFIG } from "@mergeloop/handlers";
import { Batch, migrate, primaryServices } from "@mergeloop/workspace";
import * as Http from "alchemy/Http";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { expect, it } from "vitest";
import { ApiLive } from "../src/Http.ts";
import { webhookServices } from "../src/Mount.ts";
import { RepoQueues } from "../src/RepoQueues.ts";
import { handlerServices, pullStatusOver } from "../src/Services.ts";
import { Workspaces } from "../src/Workspaces.ts";

it("preserves HEAD on existing GET routes when the dashboard fallback is mounted", async () => {
  const stores = primaryServices.pipe(
    Layer.provideMerge(Layer.effectDiscard(migrate)),
    Layer.provideMerge(Batch.sqlite),
    Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
  );
  const services = webhookServices.pipe(
    Layer.provideMerge(pullStatusOver("https://mergeloop.test")),
    Layer.provideMerge(
      Layer.mergeAll(
        handlerServices({
          publicUrl: "https://mergeloop.test",
          secretKey: Redacted.make("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="),
          limiter: Limiter.memory(),
        }),
        Workspaces.layerMemory(1),
        Layer.merge(RepoQueues.lanes, RepoQueues.wake).pipe(
          Layer.provideMerge(RepoQueues.layerMemory),
        ),
      ),
    ),
    Layer.provideMerge(stores),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    ApiLive({ devRoutes: false }).pipe(Layer.provide(services), Layer.provide(Http.Platform)),
    { routerConfig: ROUTER_CONFIG },
  );
  try {
    for (const path of ["/api/health", "/auth/login"]) {
      const get = await handler(new Request(`https://mergeloop.test${path}`));
      expect(get.status, path).toBe(path === "/api/health" ? 200 : 303);
      const head = await handler(new Request(`https://mergeloop.test${path}`, { method: "HEAD" }));
      expect.soft(head.status, `HEAD ${path} should use its existing GET route`).toBe(get.status);
      expect.soft(head.headers.get("content-type"), path).toBe(get.headers.get("content-type"));
      expect.soft(await head.text(), path).toBe("");
    }
  } finally {
    await dispose();
  }
});
