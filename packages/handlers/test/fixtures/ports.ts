// Wrong ports the walk must reject. For each group: one that does nothing (every route answers
// 200 with an empty body) and one that does everything (the real handlers, blind to who calls: a
// workspace route takes every caller as a user of every workspace; a flow is handed the
// signed-in user's browser whatever the request held). And three subtly wrong ways to store a
// model key, which answer every status right: one writes to a workspace named in the body, one
// writes before it checks the caller, one writes before the provider takes the key.
import { Unprocessable } from "@mergeloop/api/errors";
import { PORTS, SettingsHandlers } from "@mergeloop/api/handlers";
import { CurrentCaller } from "@mergeloop/auth";
import { apiKeySecret, Scope, Vault, type VaultShape } from "@mergeloop/vault";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { Headers, type HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { workspace } from "../../src/common.ts";
import {
  AuthLive,
  type GROUPS,
  ModelProviders,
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
  repo: (id: number) => Effect.succeed(id),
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

type Request = {
  readonly params: { readonly id: number; readonly provider: string };
  readonly payload: { readonly value: string };
  readonly request: HttpServerRequest.HttpServerRequest;
};
type SetApiKey = (request: Request) => Effect.Effect<unknown, unknown, unknown>;

/** The real settings port, its `setApiKey` replaced by `make`'s. */
const settingsWith = (
  make: (deps: {
    readonly vault: VaultShape;
    readonly providers: Context.Service.Shape<typeof ModelProviders>;
    readonly real: Record<string, SetApiKey>;
  }) => SetApiKey,
) =>
  Layer.effect(
    SettingsHandlers,
    Effect.gen(function* () {
      const real = (yield* SettingsHandlers) as unknown as Record<string, SetApiKey>;
      const setApiKey = make({ vault: yield* Vault, providers: yield* ModelProviders, real });
      return { ...real, setApiKey } as never;
    }),
  ).pipe(Layer.provide(SettingsLive)) as unknown as Layer.Layer<never, never, never>;

const secretOf = (r: Request) => apiKeySecret(r.params.provider as "anthropic");

/** Checks the caller against the path's workspace, then stores the key in the body's. */
export const writesToTheBodysWorkspace = settingsWith(
  ({ vault, real }) =>
    (r) =>
      Effect.gen(function* () {
        const id = yield* workspace(r.params.id);
        const body = JSON.parse(yield* r.request.text) as Record<string, unknown>;
        const target = Number(body.workspace ?? body.workspace_id ?? body.installation_id ?? id);
        yield* vault.set(Scope.installation(target), secretOf(r), r.payload.value);
        return yield* (real.settings as SetApiKey)(r);
      }),
);

/** Stores the key, then checks the caller. */
export const writesBeforeTheCallerCheck = settingsWith(
  ({ vault, real }) =>
    (r) =>
      Effect.gen(function* () {
        yield* vault.set(Scope.installation(r.params.id), secretOf(r), r.payload.value);
        return yield* (real.setApiKey as SetApiKey)(r);
      }),
);

/** Checks the caller, stores the key, then asks the provider whether it takes it. */
export const writesBeforeTheProviderCheck = settingsWith(
  ({ vault, providers, real }) =>
    (r) =>
      Effect.gen(function* () {
        const id = yield* workspace(r.params.id);
        yield* vault.set(Scope.installation(id), secretOf(r), r.payload.value);
        const check = yield* providers.checkApiKey("anthropic", Redacted.make(r.payload.value));
        if (check._tag === "Invalid") return yield* new Unprocessable({ message: check.why });
        return yield* (real.settings as SetApiKey)(r);
      }),
);
