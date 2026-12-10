import { QueueStatus } from "@mergeloop/api/dev";
import type { ProbeReport } from "@mergeloop/store/probe";
import * as Http from "alchemy/Http";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { ApiLive } from "../src/Http.ts";
import { TICK_AFTER_MS } from "../src/RepoQueue.ts";
import { RepoQueues } from "../src/RepoQueues.ts";
import { Workspaces } from "../src/Workspaces.ts";

// The router the Worker serves, over in-memory services: no Worker, no D1, no Durable Object.
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

const serve = (
  options: {
    readonly devRoutes?: boolean;
    readonly workspaces?: Layer.Layer<Workspaces>;
    readonly queues?: Layer.Layer<RepoQueues>;
  } = {},
) => {
  const { handler, dispose } = HttpRouter.toWebHandler(
    ApiLive({ devRoutes: options.devRoutes ?? false }).pipe(
      Layer.provide([
        options.workspaces ?? Workspaces.layerMemory(3),
        options.queues ?? RepoQueues.layerMemory,
      ]),
      Layer.provide(Http.Platform),
    ),
  );
  disposers.push(dispose);
  return (path: string, method = "GET") => handler(new Request(`http://test${path}`, { method }));
};

const json = async (response: Response) => ({
  status: response.status,
  body: response.status === 200 ? await response.json() : undefined,
});

const status = async (response: Response) => {
  expect(response.status).toBe(200);
  return Schema.decodeUnknownSync(QueueStatus)(await response.json());
};

const queue = "/api/dev/installations/42/repos/o/r/queue";
const wake = "/api/dev/installations/42/repos/o/r/wake";
const storeProbe = "/api/dev/store-probe";

const measured = (max: number) => ({ max, capped: false, refusal: "why" });

/** Queues whose probe answers `report`; the rest unavailable. */
const probing = (report: ProbeReport) =>
  Layer.succeed(
    RepoQueues,
    RepoQueues.of({
      wake: () => Effect.die("unused"),
      status: () => Effect.die("unused"),
      probe: Effect.succeed(report),
    }),
  );

describe("system", () => {
  it("health reports the version and the workspace count", async () => {
    const res = await json(await serve()("/api/health"));
    expect(res).toEqual({ status: 200, body: { version: pkg.version, workspaces: 3 } });
  });

  it("health answers 503 when the store is unavailable", async () => {
    const res = await serve({ workspaces: Workspaces.layerUnavailable })("/api/health");
    expect(res.status).toBe(503);
  });
});

describe("v1 pull", () => {
  const pull = (path: string) => serve()(`/api/v1/repos/${path}`);

  it("is not found while MergeLoop is on no repo", async () => {
    expect((await pull("o/r/pulls/7")).status).toBe(404);
  });

  it("takes PR numbers from 1 to the largest u32", async () => {
    expect((await pull("o/r/pulls/1")).status).toBe(404);
    expect((await pull("o/r/pulls/4294967295")).status).toBe(404);
    expect((await pull("o/r/pulls/0")).status).toBe(400);
    expect((await pull("o/r/pulls/4294967296")).status).toBe(400);
  });

  it("refuses numbers not in decimal digits", async () => {
    for (const n of ["1e2", "0x10", "-1", "1.5", "+7", "%20"]) {
      expect((await pull(`o/r/pulls/${n}`)).status, n).toBe(400);
    }
  });

  it("refuses an owner or name holding a slash", async () => {
    expect((await pull("a%2Fb/c/pulls/1")).status).toBe(400);
    expect((await pull("a/b%2Fc/pulls/1")).status).toBe(400);
  });

  it("never routes an empty owner or name", async () => {
    expect((await pull("/r/pulls/1")).status).toBe(404);
    expect((await pull("o//pulls/1")).status).toBe(404);
  });
});

describe("dev routes", () => {
  it("are not served by the production composition", async () => {
    const get = serve();
    expect((await get(queue)).status).toBe(404);
    expect((await get(wake, "POST")).status).toBe(404);
    expect((await get(storeProbe, "POST")).status).toBe(404);
  });

  it("wake records the time on the repo's own queue", async () => {
    const get = serve({ devRoutes: true });
    const before = await json(await get(queue));
    expect(before).toEqual({
      status: 200,
      body: { key: "42/o/r", woke_at: null, alarm_at: null, ticks: 0 },
    });

    const woken = await status(await get(wake, "POST"));
    expect(woken.alarm_at).toBe((woken.woke_at ?? 0) + TICK_AFTER_MS);

    const other = await json(await get("/api/dev/installations/43/repos/o/r/queue"));
    expect(other.body).toMatchObject({ key: "43/o/r", woke_at: null });
  });

  it("a later wake keeps the earlier pending alarm", async () => {
    const get = serve({ devRoutes: true });
    const first = await status(await get(wake, "POST"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await status(await get(wake, "POST"));
    expect(second.woke_at).toBeGreaterThan(first.woke_at ?? 0);
    expect(second.alarm_at).toBe(first.alarm_at);
  });

  it("refuses a repo key that would alias another", async () => {
    const get = serve({ devRoutes: true });
    expect((await get("/api/dev/installations/1/repos/a%2Fb/c/queue")).status).toBe(400);
    expect((await get("/api/dev/installations/0/repos/a/b/queue")).status).toBe(400);
  });

  it("answer 503 when the queue actor is unavailable", async () => {
    const get = serve({ devRoutes: true, queues: RepoQueues.layerUnavailable });
    expect((await get(queue)).status).toBe(503);
    expect((await get(wake, "POST")).status).toBe(503);
    expect((await get(storeProbe, "POST")).status).toBe(503);
  });

  it("store probe answers the report in the API's names", async () => {
    const get = serve({
      devRoutes: true,
      queues: probing({
        checks: [{ name: "c", ok: true, detail: "d" }],
        limits: {
          value: measured(1),
          row: measured(2),
          boundParameters: measured(3),
          statement: measured(4),
          statement100KiB: true,
          storeRowLimit: 5,
        },
      }),
    });
    expect(await json(await get(storeProbe, "POST"))).toEqual({
      status: 200,
      body: {
        checks: [{ name: "c", ok: true, detail: "d" }],
        limits: {
          value: measured(1),
          row: measured(2),
          bound_parameters: measured(3),
          statement: measured(4),
          statement_100kib: true,
          store_row_limit: 5,
        },
      },
    });
    expect((await get(storeProbe)).status).toBe(404);
  });
});
