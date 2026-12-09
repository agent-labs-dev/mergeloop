// A workspace's settings: its model keys and ChatGPT login (`settings`, `set_api_key`,
// `delete_api_key`, `start_chatgpt_login`, `poll_chatgpt_login`, `delete_chatgpt_login` of
// `crates/web/src/api.rs`), and the defaults its repos follow (`repo_defaults`,
// `set_repo_defaults`). Each is a call across the workspace, so a signed-in user's of it only.
//
// The keys are the vault's: a view says which are set, by hint and time, never a value. Checking
// a key and the ChatGPT sign-in call out to the provider (`ModelProviders`).
//
// A repo's config and skill (`repo_config`, `propose_repo_config`, `repo_skill`,
// `update_repo_skill`, `update_repo`) read and write the repo on GitHub, and wait for the repo
// ticket: they run the checks the Rust's run first, then answer 501.
import type { OutOfRange } from "@mergeloop/api";
import {
  type ApiError,
  BadGateway,
  BadRequest,
  Conflict,
  NotFound,
  Unprocessable,
} from "@mergeloop/api/errors";
import { notImplementedPort, SettingsHandlers } from "@mergeloop/api/handlers";
import type { ApiViews } from "@mergeloop/api/routes";
import type { CurrentCaller } from "@mergeloop/auth";
import { Provider, RepoConfig, Str } from "@mergeloop/core";
import {
  apiKeySecret,
  CHATGPT_DEVICE_LOGIN,
  CHATGPT_LOGIN,
  Scope,
  Vault,
  type VaultShape,
} from "@mergeloop/vault";
import { Settings } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { internal, repo, workspace } from "./common.ts";
import { InstanceDefaults } from "./InstanceDefaults.ts";
import { onOneClock } from "./OneClock.ts";
import { DeviceLogin, ModelProviders } from "./Providers.ts";

type SettingsView = ApiViews.SettingsView;
type RepoDefaultsView = ApiViews.RepoDefaultsView;
type WorkspaceDefaultsView = ApiViews.WorkspaceDefaultsView;
type TaskModelView = ApiViews.TaskModelView;

const vaultFailed = internal("the vault");
const storeFailed = internal("the store");

/** `From<Provider> for ProviderView`. */
export const providerView = (p: Provider.Provider): ApiViews.ProviderView => ({
  id: Provider.asStr(p),
  name: Provider.name(p),
  models: Provider.models(p).map((m) => ({ id: m.id, name: m.name })),
});

const secretView = (s: { readonly hint: string; readonly updatedAt: string }) => ({
  hint: s.hint,
  updated_at: s.updatedAt,
});

const decodeDevice = Schema.decodeUnknownEffect(Schema.fromJsonString(DeviceLogin));
const encodeDevice = Schema.encodeEffect(Schema.fromJsonString(DeviceLogin));

/** `device_login`: the sign-in the user has yet to finish, if any. */
const deviceLogin = (vault: VaultShape, id: number) =>
  Effect.gen(function* () {
    const read = yield* vault.get(Scope.installation(id), CHATGPT_DEVICE_LOGIN);
    if (Option.isNone(read)) return Option.none<DeviceLogin>();
    // The parse error would quote the JSON, which holds the device's secret id.
    const device = yield* decodeDevice(Redacted.value(read.value.value)).pipe(
      Effect.mapError(() => ({ _tag: "BadDeviceLogin", message: "does not parse" })),
    );
    return Option.some(device);
  }).pipe(Effect.mapError(vaultFailed));

/** `interval_secs as u32`. */
const asU32 = (n: number) => Number(BigInt.asUintN(32, BigInt(Math.trunc(n))));

/** `settings_view`: in the Rust's order, each provider's key, the login, then the sign-in. */
const settingsView = (vault: VaultShape, id: number): Effect.Effect<SettingsView, ApiError> =>
  Effect.gen(function* () {
    const scope = Scope.installation(id);
    const api_keys: Array<ApiViews.ApiKeyView> = [];
    for (const provider of Provider.SUPPORTED) {
      const key = yield* vault
        .status(scope, apiKeySecret(provider))
        .pipe(Effect.mapError(vaultFailed));
      api_keys.push({
        provider: providerView(provider),
        key: Option.getOrNull(Option.map(key, secretView)),
      });
    }
    const login = yield* vault.status(scope, CHATGPT_LOGIN).pipe(Effect.mapError(vaultFailed));
    const device = yield* deviceLogin(vault, id);
    return {
      api_keys,
      chatgpt: {
        login: Option.getOrNull(Option.map(login, secretView)),
        sign_in: Option.getOrNull(
          Option.map(device, (d) => ({
            user_code: d.user_code,
            verification_url: d.verification_url,
            interval_secs: asU32(d.interval_secs),
          })),
        ),
      },
    };
  });

/** `provider`: one a repo can choose, else 404 `no provider "x"`. */
const providerOf = (id: string): Effect.Effect<Provider.Provider, ApiError> =>
  Option.match(
    Option.filter(Provider.parse(id), (p) => Provider.SUPPORTED.includes(p)),
    {
      onNone: () => Effect.fail(new NotFound({ message: `no provider ${Str.debugStr(id)}` })),
      onSome: Effect.succeed,
    },
  );

const taskModelView = (t: Option.Option<RepoConfig.TaskModel>): TaskModelView | null =>
  Option.getOrNull(Option.map(t, (m) => ({ provider: m.provider, model: m.model })));

/** `From<WorkspaceDefaults> for WorkspaceDefaultsView`. */
const defaultsViewOf = (d: RepoConfig.WorkspaceDefaults): WorkspaceDefaultsView => ({
  label: d.label,
  batch_size: d.batch_size,
  provider: d.agent.provider,
  model: d.agent.model,
  effort: d.agent.effort,
  overrides: {
    rebase: taskModelView(d.agent.overrides.rebase),
    fix: taskModelView(d.agent.overrides.fix),
    review: taskModelView(d.agent.overrides.review),
  },
  fix_ci: d.fix_ci.enabled,
  fix_ci_attempts: d.fix_ci.attempts,
});

type DefaultsIn = typeof ApiViews.WorkspaceDefaultsIn.Type;

/** `From<WorkspaceDefaultsView> for WorkspaceDefaults`: the label and models trimmed. */
const defaultsOf = (v: DefaultsIn): RepoConfig.WorkspaceDefaults => {
  const model = (t: TaskModelView | null | undefined) =>
    Option.map(Option.fromNullishOr(t), (m) => ({
      provider: m.provider,
      model: Str.trim(m.model),
    }));
  return {
    label: Str.trim(v.label),
    batch_size: v.batch_size,
    agent: {
      provider: v.provider,
      model: Str.trim(v.model),
      effort: v.effort,
      overrides: {
        rebase: model(v.overrides?.rebase),
        fix: model(v.overrides?.fix),
        review: model(v.overrides?.review),
      },
    },
    fix_ci: { enabled: v.fix_ci, attempts: v.fix_ci_attempts },
  };
};

type Deps = {
  readonly vault: VaultShape;
  readonly settings: Context.Service.Shape<typeof Settings>;
  readonly instance: RepoConfig.RepoSettings;
  readonly providers: Context.Service.Shape<typeof ModelProviders>;
};

/** `defaults_view`: what the workspace's repos inherit, as its defaults. */
const defaultsView = (d: Deps, id: number): Effect.Effect<RepoDefaultsView, ApiError> =>
  d.settings.inherited(id, d.instance).pipe(
    Effect.mapError(storeFailed),
    Effect.map((inherited) => ({
      defaults: defaultsViewOf(RepoConfig.workspaceFromSettings(inherited)),
      efforts: [...RepoConfig.EFFORTS],
      providers: Provider.SUPPORTED.map(providerView),
    })),
  );

const logged = (message: string, annotations: Record<string, unknown>) =>
  Effect.logInfo(message).pipe(Effect.annotateLogs(annotations));

/** The routes that call out to a provider fail as the Rust's: the provider's word, as 502. */
const providerError = <A, R>(
  self: Effect.Effect<A, import("./Providers.ts").ProviderFailed | ApiError, R>,
): Effect.Effect<A, ApiError, R> =>
  Effect.mapError(self, (e) =>
    e._tag === "ProviderFailed" ? new BadGateway({ message: e.message }) : e,
  );

/** The routes not ported yet, each answering 501. */
const later = notImplementedPort("settings");

/** A write on a repo: `caller.workspace(id)`, then `caller.repo(id, repo)`. */
const repoWrite = (p: {
  readonly id: number | OutOfRange;
  readonly owner: string;
  readonly name: string;
}) => Effect.andThen(workspace(p.id), repo(p.id, p.owner, p.name));

const make = (d: Deps) => {
  const { vault } = d;
  const view = (id: number) => settingsView(vault, id);
  const w = (id: number | OutOfRange): Effect.Effect<number, ApiError, CurrentCaller> =>
    workspace(id);
  return onOneClock(
    SettingsHandlers.of({
      // Not ported: each runs the checks its Rust handler runs before it acts, then 501.
      repoConfig: (r) =>
        Effect.andThen(repo(r.params.id, r.params.owner, r.params.name), later.repoConfig(r)),
      repoSkill: (r) =>
        Effect.andThen(repo(r.params.id, r.params.owner, r.params.name), later.repoSkill(r)),
      proposeRepoConfig: (r) => Effect.andThen(repoWrite(r.params), later.proposeRepoConfig(r)),
      updateRepoSkill: (r) => Effect.andThen(repoWrite(r.params), later.updateRepoSkill(r)),
      updateRepo: (r) => Effect.andThen(repoWrite(r.params), later.updateRepo(r)),
      settings: ({ params }) => Effect.flatMap(w(params.id), view),
      setApiKey: ({ params, payload }) =>
        Effect.gen(function* () {
          const id = yield* w(params.id);
          const provider = yield* providerOf(params.provider);
          const key = Str.trim(payload.value);
          if (key === "") return yield* new BadRequest({ message: "the key is empty" });
          const check = yield* providerError(
            d.providers.checkApiKey(provider, Redacted.make(key, { label: "api-key" })),
          );
          if (check._tag === "Invalid") {
            return yield* new Unprocessable({
              message: `${Provider.name(provider)} rejected the key: ${check.why}`,
            });
          }
          yield* vault
            .set(Scope.installation(id), apiKeySecret(provider), Redacted.make(key))
            .pipe(Effect.mapError(vaultFailed));
          yield* logged("an API key was changed", { installation: id, provider });
          return yield* view(id);
        }),
      deleteApiKey: ({ params }) =>
        Effect.gen(function* () {
          const id = yield* w(params.id);
          const provider = yield* providerOf(params.provider);
          yield* vault
            .delete(Scope.installation(id), apiKeySecret(provider))
            .pipe(Effect.mapError(vaultFailed));
          yield* logged("an API key was removed", { installation: id, provider });
          return yield* view(id);
        }),
      // In place of any unfinished sign-in. Kept in the vault: the next poll may reach another
      // isolate.
      startChatgptLogin: ({ params }) =>
        Effect.gen(function* () {
          const id = yield* w(params.id);
          const device = yield* providerError(d.providers.startChatGpt);
          const json = yield* encodeDevice(device).pipe(
            Effect.mapError(() => vaultFailed({ _tag: "BadDeviceLogin" })),
          );
          yield* vault
            .setWithHint(
              Scope.installation(id),
              CHATGPT_DEVICE_LOGIN,
              Redacted.make(json),
              device.user_code,
            )
            .pipe(Effect.mapError(vaultFailed));
          return yield* view(id);
        }),
      // Two writes, the login and then the sign-in's removal: the vault has no batch. A cut
      // between them leaves the login kept and the sign-in pending; the next poll asks OpenAI
      // again, which refuses the used code, so that poll removes the sign-in and answers 422,
      // and the login stays. The other order would lose a login OpenAI already gave.
      pollChatgptLogin: ({ params }) =>
        Effect.gen(function* () {
          const id = yield* w(params.id);
          const scope = Scope.installation(id);
          const device = yield* deviceLogin(vault, id);
          if (Option.isNone(device)) {
            return yield* new Conflict({ message: "no ChatGPT sign-in to finish: start one" });
          }
          const polled = yield* Effect.result(d.providers.pollChatGpt(device.value));
          if (polled._tag === "Failure") {
            if (polled.failure._tag !== "ProviderFailed") return yield* polled.failure;
            yield* vault.delete(scope, CHATGPT_DEVICE_LOGIN).pipe(Effect.mapError(vaultFailed));
            return yield* new Unprocessable({ message: polled.failure.message });
          }
          if (Option.isSome(polled.success)) {
            const login = polled.success.value;
            yield* vault
              .setWithHint(scope, CHATGPT_LOGIN, login.json, login.hint)
              .pipe(Effect.mapError(vaultFailed));
            yield* vault.delete(scope, CHATGPT_DEVICE_LOGIN).pipe(Effect.mapError(vaultFailed));
            yield* logged("a ChatGPT login was added", { installation: id });
          }
          return yield* view(id);
        }),
      // Two deletes, as the vault deletes one secret a call; repeating it is harmless, and a cut
      // between them leaves only the sign-in, which the repeat removes.
      deleteChatgptLogin: ({ params }) =>
        Effect.gen(function* () {
          const id = yield* w(params.id);
          const scope = Scope.installation(id);
          yield* vault.delete(scope, CHATGPT_LOGIN).pipe(Effect.mapError(vaultFailed));
          yield* vault.delete(scope, CHATGPT_DEVICE_LOGIN).pipe(Effect.mapError(vaultFailed));
          yield* logged("a ChatGPT login was removed", { installation: id });
          return yield* view(id);
        }),
      repoDefaults: ({ params }) => Effect.flatMap(w(params.id), (id) => defaultsView(d, id)),
      // Applies at once, with no PR, to every repo that follows the workspace.
      setRepoDefaults: ({ params, payload }) =>
        Effect.gen(function* () {
          const id = yield* w(params.id);
          const defaults = defaultsOf(payload);
          const why = RepoConfig.check(RepoConfig.workspaceOver(defaults, d.instance));
          if (Option.isSome(why)) return yield* new Unprocessable({ message: why.value });
          const now = yield* Clock.currentTimeMillis;
          yield* d.settings
            .set(id, "repo_defaults", defaults, now)
            .pipe(Effect.mapError(storeFailed));
          yield* logged("set the repo defaults", { installation: id });
          return yield* defaultsView(d, id);
        }),
    }),
  );
};

export const SettingsLive: Layer.Layer<
  SettingsHandlers,
  never,
  Vault | Settings | InstanceDefaults | ModelProviders
> = Layer.effect(
  SettingsHandlers,
  Effect.gen(function* () {
    return make({
      vault: yield* Vault,
      settings: yield* Settings,
      instance: yield* InstanceDefaults,
      providers: yield* ModelProviders,
    });
  }),
);
