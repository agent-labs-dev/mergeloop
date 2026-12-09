// Wrong ports the walk, or the comparison with the Rust, must reject. For each group: one that does nothing (every route answers
// 200 with an empty body) and one that does everything (the real handlers, blind to who calls: a
// workspace route takes every caller as a user of every workspace; a flow is handed the
// signed-in user's browser whatever the request held). And three subtly wrong ways to store a
// model key, which answer every status right: one writes to a workspace named in the body, one
// writes before it checks the caller, one writes before the provider takes the key. And three
// wrong ways to read history: one reads every tenant's rows, one drops a page's cursor, one
// computes the statistics over the wrong window.
import { Unprocessable } from "@mergeloop/api/errors";
import { PORTS, QueueHandlers, SettingsHandlers } from "@mergeloop/api/handlers";
import { CurrentCaller } from "@mergeloop/auth";
import type { StoreError } from "@mergeloop/store/errors";
import { apiKeySecret, Scope, Vault, type VaultShape } from "@mergeloop/vault";
import { History } from "@mergeloop/workspace";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { Headers, type HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { workspace } from "../../src/common.ts";
import {
  AuthLive,
  BillingLive,
  type GROUPS,
  ModelProviders,
  OAuthLive,
  QueueLive,
  ReviewSettingsLive,
  ReviewStatsLive,
  SettingsLive,
  WebhooksLive,
} from "../../src/index.ts";
import { make as queuePort } from "../../src/queue.ts";
import { headersOf } from "../routes.ts";
import { REPOS } from "../seed.ts";

type Group = (typeof GROUPS)[number];

const LIVE = {
  auth: AuthLive,
  oauth: OAuthLive,
  settings: SettingsLive,
  reviewSettings: ReviewSettingsLive,
  queue: QueueLive,
  reviewStats: ReviewStatsLive,
  billing: BillingLive,
  webhooks: WebhooksLive,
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

/** Every repo the walk's workspaces have, as a user who reads them all would read them. */
const EVERY_REPO = Object.values(REPOS).map((r) => r.name);

/** A caller who is everyone: a user of every workspace, who reads every repo. */
const everyone = {
  _tag: "User",
  workspace: (id: number) => Effect.succeed(id),
  workspaceRepos: (id: number) =>
    Effect.succeed([
      id,
      { names: EVERY_REPO, keys: new Set(EVERY_REPO.map((n) => n.toLowerCase())) },
    ]),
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

type Reads = Context.Service.Shape<typeof History>;

/** The real queue port, over `History` as `wrap` reads it. */
const queueOver = (wrap: (h: Reads) => Reads) =>
  Layer.effect(
    QueueHandlers,
    Effect.map(History, (h) => queuePort(wrap(h))),
  ) as unknown as Layer.Layer<never, never, never>;

/** Every installation the walk's world has. */
const EVERY_INSTALLATION = [1, 2];

/**
 * Reads every installation's rows wherever it is asked for one: a store whose tenant predicate
 * was left out. The repo ids it is handed still filter: so only a repo that moved between
 * installations, whose id both hold, shows the leak.
 */
export const readsAllTenants = queueOver((h) => {
  const all = <A>(read: (id: number) => Effect.Effect<ReadonlyArray<A>, StoreError>) =>
    Effect.map(Effect.forEach(EVERY_INSTALLATION, read), (rows) => rows.flat());
  return {
    ...h,
    exits: (q, now) =>
      Effect.map(
        all((installationId) => h.exits({ ...q, installationId }, now)),
        (rows) => [...rows].sort((a, b) => b.id - a.id).slice(0, q.limit),
      ),
    reposNamed: (_, names) => all((id) => h.reposNamed(id, names)),
  };
});

/** Answers history with its page, but never the cursor to the next. */
export const pageWithoutCursor = Layer.effect(
  QueueHandlers,
  Effect.map(History, (h) => {
    const real = queuePort(h);
    return {
      ...real,
      history: (r: Parameters<typeof real.history>[0]) =>
        Effect.map(real.history(r), (page) => ({ ...(page as object), next: null })),
    } as never;
  }),
) as unknown as Layer.Layer<never, never, never>;

/** Pages on with the cursor, but drops the filters once it has one: outcome, author, repo. */
export const cursorDropsItsFilters = Layer.effect(
  QueueHandlers,
  Effect.map(History, (h) => {
    const real = queuePort(h);
    type Request = Parameters<typeof real.history>[0];
    return {
      ...real,
      history: (r: Request) =>
        real.history(
          r.query.before === undefined
            ? r
            : {
                ...r,
                query: { days: r.query.days, before: r.query.before },
              },
        ),
    } as never;
  }),
) as unknown as Layer.Layer<never, never, never>;

/** The statistics a day off: each window reaches one day further back than it should. */
export const statsOverTheWrongWindow = queueOver((h) => ({
  ...h,
  exitStats: (id, slice, fromDays, toDays, now) =>
    h.exitStats(id, slice, fromDays + 1, toDays, now),
  developerStats: (id, slice, days, now) => h.developerStats(id, slice, days + 1, now),
  stepStats: (id, slice, days, now) => h.stepStats(id, slice, days + 1, now),
  spendStats: (id, slice, days, now) => h.spendStats(id, slice, days + 1, now),
}));
