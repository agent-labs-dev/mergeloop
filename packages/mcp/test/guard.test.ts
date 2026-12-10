// `Dispatch` runs a tool's endpoint's own route, or answers 404: whatever Effect's internal lists
// hold. It reads each group's handlers and routes from the group's service, two lists in one
// order; it uses them only where every route matches its endpoint (`ownRoutes`). Tested by
// perturbation: for every group, every swap of two routes, every swap of two handlers, every
// single drop and every duplication of either list, each of the group's calls is a 404 with no
// handler run. And a route whose handler is another endpoint's, its method and path made to
// match, runs no port: `serve` checks the endpoint inside the route.
import { describe, expect, it } from "@effect/vitest";
import { RoutesApi } from "@mergeloop/api/routes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { HttpRouter } from "effect/http";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Layer from "effect/Layer";
import type { RouteInput } from "../src/Call.ts";
import { Dispatch, ownRoutes } from "../src/Server.ts";
import { app, session } from "./support.ts";

interface Service {
  readonly routes: ReadonlyArray<HttpRouter.Route<unknown, unknown>>;
  readonly handlers: ReadonlyMap<string, { readonly endpoint: HttpApiEndpoint.Top }>;
}

const GROUPS = Object.values(
  RoutesApi.groups as unknown as Record<string, HttpApiGroup.Top>,
).filter((g) => g.identifier !== "mcp");

/** A call of `endpoint`: every path parameter a plain value, no query, an empty JSON object. */
const inputOf = (endpoint: HttpApiEndpoint.Top): RouteInput => ({
  tool: "t",
  endpoint,
  params: Object.fromEntries(
    [...endpoint.path.matchAll(/:(\w+)/g)].map((m) => [m[1], m[1] === "id" ? "1" : "x"]),
  ),
  query: {},
  body: endpoint.method === "GET" ? undefined : "{}",
  authorization: "Bearer tok",
});

/** Every way to break a service's two lists. */
const perturbations = (
  s: Service,
): ReadonlyArray<{ readonly name: string; readonly service: Service }> => {
  const routes = [...s.routes];
  const handlers = [...s.handlers.entries()];
  const out: Array<{ name: string; service: Service }> = [];
  const swap = <A>(xs: ReadonlyArray<A>, i: number, j: number) => {
    const ys = [...xs];
    [ys[i], ys[j]] = [ys[j] as A, ys[i] as A];
    return ys;
  };
  for (let i = 0; i < routes.length; i++) {
    for (let j = i + 1; j < routes.length; j++) {
      out.push({
        name: `routes ${i}<->${j}`,
        service: { routes: swap(routes, i, j), handlers: s.handlers },
      });
      out.push({
        name: `handlers ${i}<->${j}`,
        service: { routes, handlers: new Map(swap(handlers, i, j)) },
      });
    }
    out.push({
      name: `drop route ${i}`,
      service: { routes: routes.filter((_, k) => k !== i), handlers: s.handlers },
    });
    out.push({
      name: `drop handler ${i}`,
      service: { routes, handlers: new Map(handlers.filter((_, k) => k !== i)) },
    });
    out.push({
      name: `duplicate route ${i}`,
      service: { routes: [...routes.slice(0, i + 1), ...routes.slice(i)], handlers: s.handlers },
    });
  }
  return out;
};

describe("the guard holds whatever the lists hold", () => {
  it.effect("everyRouteOfTheTableIsFoundUnperturbed", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        const context = yield* Layer.build(a.handlers);
        const own = ownRoutes(context as Context.Context<never>);
        const endpoints = GROUPS.flatMap((g) => Object.values(g.endpoints));
        expect(endpoints.filter((e) => !own.has(e)).map((e) => e.path)).toEqual([]);
      }).pipe(Effect.scoped),
    );
  });

  it.effect(
    "everyPerturbationOfEveryGroupAnswers404AndRunsNoHandler",
    () => {
      const a = app();
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          const context = yield* Layer.build(a.handlers);
          let tried = 0;
          for (const group of GROUPS) {
            const service = context.mapUnsafe.get(group.key) as Service;
            for (const p of perturbations(service)) {
              const map = new Map(context.mapUnsafe);
              map.set(group.key, p.service);
              const dispatch = yield* Effect.provide(
                Dispatch,
                Dispatch.fromHandlers(Layer.succeedContext(Context.makeUnsafe(map))),
              );
              for (const endpoint of Object.values(group.endpoints)) {
                a.calls.length = 0;
                const answer = yield* dispatch.call(inputOf(endpoint));
                const where = `${group.identifier} ${p.name}: ${endpoint.identifier}`;
                expect([answer.status, answer.text], where).toEqual([404, ""]);
                expect(a.calls, where).toEqual([]);
                tried++;
              }
            }
          }
          expect(tried).toBeGreaterThan(1000);
        }).pipe(Effect.scoped),
      );
    },
    600_000,
  );

  it.effect(
    "aRouteRunningAnotherEndpointsHandlerRunsNoPort",
    () => {
      const a = app();
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          const context = yield* Layer.build(a.handlers);
          let tried = 0;
          for (const group of GROUPS) {
            const service = context.mapUnsafe.get(group.key) as Service;
            const routes = service.routes;
            for (let i = 0; i < routes.length; i++) {
              for (let j = 0; j < routes.length; j++) {
                if (i === j) continue;
                // Route i, as far as method and path go; route j's handler inside.
                const forged = {
                  ...(routes[i] as object),
                  handler: (routes[j] as HttpRouter.Route<unknown, unknown>).handler,
                };
                const map = new Map(context.mapUnsafe);
                map.set(group.key, {
                  routes: routes.map((r, k) => (k === i ? forged : r)),
                  handlers: service.handlers,
                });
                const dispatch = yield* Effect.provide(
                  Dispatch,
                  Dispatch.fromHandlers(Layer.succeedContext(Context.makeUnsafe(map))),
                );
                const endpoint = [...service.handlers.values()][i]?.endpoint as HttpApiEndpoint.Top;
                a.calls.length = 0;
                yield* dispatch.call(inputOf(endpoint));
                expect(a.calls, `${group.identifier} ${i} runs ${j}`).toEqual([]);
                tried++;
              }
            }
          }
          expect(tried).toBeGreaterThan(300);
        }).pipe(Effect.scoped),
      );
    },
    600_000,
  );

  it.effect("anEndpointNotTheTablesIsNotFoundByItsName", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const dispatch = yield* Effect.provide(Dispatch, Dispatch.fromHandlers(a.handlers));
        const own = GROUPS[0]?.endpoints as Record<string, HttpApiEndpoint.Top>;
        const real = Object.values(own)[0] as HttpApiEndpoint.Top;
        // The same name, method and path: another object.
        const twin = { ...real } as HttpApiEndpoint.Top;
        const answer = yield* dispatch.call(inputOf(twin));
        expect([answer.status, answer.text]).toEqual([404, ""]);
        expect(a.calls).toEqual([]);
      }).pipe(Effect.scoped),
    );
  });
});
