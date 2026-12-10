// Two wrong ports for each group, which the walks must reject: one that does nothing (every route
// answers 200 with an empty body) and one that does everything (the real handlers, blind to who
// calls: a workspace route takes every caller as a user of every workspace; a flow is handed the
// signed-in user's browser whatever the request held).
import { PORTS } from "@mergeloop/api/handlers";
import { CurrentCaller } from "@mergeloop/auth";
import * as Effect from "effect/Effect";
import { Headers, type HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import {
  AuthLive,
  type GROUPS,
  OAuthLive,
  ReviewSettingsLive,
  SettingsLive,
} from "../../src/index.ts";
import { headersOf } from "../routes.ts";

type Group = (typeof GROUPS)[number];

const LIVE = {
  auth: AuthLive,
  oauth: OAuthLive,
  settings: SettingsLive,
  reviewSettings: ReviewSettingsLive,
} as const;
type AnyPort = Record<
  string,
  (request: {
    readonly request: HttpServerRequest.HttpServerRequest;
  }) => Effect.Effect<unknown, unknown, unknown>
>;

const key = (g: Group) => PORTS[g] as unknown as Layer.Layer<never> & Effect.Effect<AnyPort>;

/** Every route of `group` answers 200, empty, whoever asks and whatever was stored. */
export const doNothing = (group: Group, endpoints: ReadonlyArray<string>) =>
  Layer.succeed(
    PORTS[group] as never,
    Object.fromEntries(
      endpoints.map((e) => [e, () => Effect.succeed(HttpServerResponse.empty({ status: 200 }))]),
    ) as never,
  ) as unknown as Layer.Layer<never, never, never>;

/** A caller who is everyone: a user of every workspace. */
const everyone = {
  _tag: "User",
  workspace: (id: number) => Effect.succeed(id),
  user: Effect.succeed({ login: "ada", installations: [] }),
} as never;

/** The real handlers of `group`, each run as `everyone`, with the user's browser. */
export const doEverything = (group: Group) =>
  Layer.effect(
    PORTS[group] as never,
    Effect.map(key(group), (port) =>
      Object.fromEntries(
        Object.entries(port).map(([e, handler]) => [
          e,
          (request: { readonly request: HttpServerRequest.HttpServerRequest }) =>
            Effect.provideService(
              handler({
                ...request,
                request: request.request.modify({
                  headers: Headers.fromInput({ ...request.request.headers, ...headersOf("user") }),
                }),
              }),
              CurrentCaller,
              everyone,
            ),
        ]),
      ),
    ),
  ).pipe(Layer.provide(LIVE[group] as unknown as Layer.Layer<never>)) as unknown as Layer.Layer<
    never,
    never,
    never
  >;
