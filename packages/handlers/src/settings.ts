// A workspace's settings: its model keys and ChatGPT login (`settings`, `set_api_key`,
// `delete_api_key`, `start_chatgpt_login`, `poll_chatgpt_login`, `delete_chatgpt_login` of
// `crates/web/src/api.rs`), and the defaults its repos follow (`repo_defaults`,
// `set_repo_defaults`). Each is a call across the workspace, so a signed-in user's of it only;
// each write is an owner's (`owners.ts`), asked of GitHub before anything else it does.
//
// The keys are the vault's: a view says which are set, by hint and time, never a value. Checking
// a key and the ChatGPT sign-in call out to the provider (`ModelProviders`, `Providers.ts`).
//
// The routes that call a provider: each call in order, what the Worker stopping after it leaves,
// and what another tab's request meanwhile does to it. `test/providerRoutes.test.ts` cuts before
// each provider and vault call and sends the request again (`providerCuts`); `test/signIn.ts` runs
// the races. A view is four vault reads: the two keys' and the login's status, and the sign-in.
//
// - `set_api_key`: (1) the provider, once (at most 15s); (2) the vault stores the key; (3) the
//   view. Cut after 1: nothing stored, and a repeat asks again. After 2: stored, as the provider
//   took it; a repeat stores it again, the same key. A refusal (401, 403) is 422 and a provider
//   down (timeout, transport, 5xx, 429, any other status) 502; neither writes. A key no provider
//   could have issued (past `MAX_KEY_CHARS`, or a character no header holds) is 422 unsent, told
//   as ours. At most 1 request to a provider and 5 vault calls.
// - `start_chatgpt_login`: (1) OpenAI starts a sign-in; (2) the vault keeps it, its code as its
//   hint, in place of any sign-in there; (3) the view. Cut after 1: a code OpenAI issued goes
//   unused and expires in 15 minutes; nothing kept. After 2: kept; the settings view shows its
//   code. A repeat, or a second click, starts another and keeps the last written. A code that is
//   no code (`USER_CODE`) is OpenAI failing: 502, nothing kept. At most 1 request and 5 vault calls.
// - `poll_chatgpt_login`: (1) the vault's sign-in, and the row it was read from; none, 409.
//   (2) OpenAI asked once whether the code was entered; past its expiry, nothing asked, as
//   OpenAI saying no. Not yet (a 403 or 404): the view, nothing written; a 429, the same, its
//   interval 5 seconds longer in this answer only. OpenAI down or its answer lost: nothing
//   written, 502. OpenAI said no: 422, and the sign-in ended, not removed: written again in place
//   of the row read, its code past its expiry, so the view no longer shows it and the next poll
//   asks nothing; one already past its expiry is not written. (3) Entered: its grant exchanged for
//   the tokens, and (4) the login written in place of the sign-in read, which goes in the same
//   write; from 3 to 4 a client gone does not stop it, and before 3 it does. A refusal of the
//   exchange: as OpenAI saying no. (5) The view.
//   Each write in place of the sign-in read looks once more if the row has changed: the same
//   sign-in (its device id), re-sealed by a key rotation or ended by another tab's refusal, is
//   written over at the version it has now; another sign-in, or none, is not: for the login, 409,
//   sign in again. So a poll writes at most twice, and reads the sign-in at most twice.
//   Cut after 1-2: nothing written; the next poll asks again. Cut after 2 with the code entered,
//   before 3: nothing; the next poll asks again, which finishes only if OpenAI answers the same
//   grant again. `FakeProviders` assumes it does, and the Rust's code is no evidence either way:
//   if OpenAI spends the device code on its first such answer, this is a second window that loses
//   the sign-in, the next poll refused, the user told to sign in again. Cut after 3, before 4: the
//   one window known to lose issued tokens. OpenAI issued them, they were never stored, and the
//   next poll's exchange of the spent code is refused: 422, sign in again. No write can come
//   before the answer that holds the tokens, so only the Worker's own death there (not a client
//   gone) reaches it; an answer lost in transit, the same. Cut after 4: the login stored and the
//   sign-in gone with it; the next poll is 409, its view the login. Cut after a refusal, before
//   its write: the sign-in still shown; the next poll asks again and is refused again. At most 2
//   requests (30s) and 8 vault calls.
//   Only three things remove a sign-in: its own login written in its place, a start, and a
//   cancel. A refusal or an expiry removes nothing, so no refusal can race a login: two tabs
//   polling one sign-in, one exchange is refused and its tab ends the sign-in; the other's login
//   is written over it, ended or not, in either order. A key rotation re-sealing the row during
//   the exchange: the login is written over the re-sealed row. A login already there, or
//   refreshed meanwhile, says nothing of whether this sign-in finished: only its own exchange
//   does. A poll never changes a sign-in started since, never brings back one cancelled, and
//   never signs in a workspace signed out during its exchange.
// - `delete_chatgpt_login`: (1) the sign-in deleted; (2) the login deleted; (3) the view. A poll's
//   login goes in only in place of the sign-in: written before 1, it is deleted by 2; after 1, it
//   finds no sign-in and writes nothing. So once it answers, the workspace is signed out,
//   whatever a poll in flight does. Cut after 1: the login kept; a repeat deletes it.
//
// Where these differ from the Rust's, on purpose: OpenAI down or its answer lost keeps the
// sign-in (502) where the Rust's ends it (422), and a 429 is not yet, with a longer interval; the
// poll's writes are of the sign-in it read, where the Rust's write and delete whatever is there,
// so two races the Rust has are gone (a login written back after a sign-out during the exchange;
// a newer sign-in removed by an older one's refusal); the login and the sign-in's removal are one
// write, where the Rust's are two and a cut between leaves both; a refusal or an expiry ends the
// sign-in in place, where the Rust's removes it, and an ended one is not shown; sign-out deletes
// the sign-in first, where the Rust's deletes the login first and a poll between the two signs the
// workspace back in; the view links only a page on OpenAI's sign-in host, else OpenAI's own; and a
// user code or a login's hint OpenAI sends is held to what one can be (`Providers.ts`).
//
// Left as the Rust's has it, not fixed here:
// - No rate limit on start or poll. A member's script, or an agent over MCP, can make the Worker
//   call OpenAI as fast as it likes, on a client id shared with every Codex user; the dashboard's
//   interval paces only the dashboard. The smallest bound is Cloudflare's rate-limiting binding,
//   keyed on the workspace: one poll a second and one start a minute, a 429 past it, no state of
//   ours. It needs a binding in `wrangler` and the Worker's env, so it goes with the Worker's
//   bindings, not this slice.
// - A sign-in's version is its row's nonce, which a key rotation's re-seal changes; the second
//   look above covers that for the sign-in, by its device id. A version the re-seal keeps (a column
//   `put` and `putReplacing` advance and `replaceCiphertext` leaves) would need no second look.
//   The slice that refreshes a login's tokens writes over the login as read, and has no device id
//   to look by: it wants that column.
//
// A repo's config and skill (`repo_config`, `propose_repo_config`, `repo_skill`,
// `update_repo_skill`, `update_repo`) read and write the repo on GitHub: `repoSettings.ts`.
import type { OutOfRange } from "@mergeloop/api";
import {
  type ApiError,
  BadGateway,
  BadRequest,
  Conflict,
  NotFound,
  Unprocessable,
} from "@mergeloop/api/errors";
import { SettingsHandlers } from "@mergeloop/api/handlers";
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
import { Pushes, Settings, Workspaces } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { internal, workspace } from "./common.ts";
import { InstanceDefaults } from "./InstanceDefaults.ts";
import { onOneClock } from "./OneClock.ts";
import { Owners, type OwnersShape } from "./owners.ts";
import { DeviceLogin, HOSTS, ModelProviders, type ProviderFailed } from "./Providers.ts";
import { GitHubAccess, QueueWake } from "./repoGitHub.ts";
import { providerView } from "./repoPlan.ts";
import { type RepoDeps, repoRoutes } from "./repoSettings.ts";

type SettingsView = ApiViews.SettingsView;
type RepoDefaultsView = ApiViews.RepoDefaultsView;
type WorkspaceDefaultsView = ApiViews.WorkspaceDefaultsView;
type TaskModelView = ApiViews.TaskModelView;

const vaultFailed = internal("the vault");
const storeFailed = internal("the store");

export { providerView };

const secretView = (s: { readonly hint: string; readonly updatedAt: string }) => ({
  hint: s.hint,
  updated_at: s.updatedAt,
});

const decodeDevice = Schema.decodeUnknownEffect(Schema.fromJsonString(DeviceLogin));
const encodeDevice = Schema.encodeEffect(Schema.fromJsonString(DeviceLogin));

/** A sign-in as the vault keeps it, and the row it was read from, for a write of what was read. */
interface Read {
  readonly device: DeviceLogin;
  readonly version: Uint8Array;
}

/** `device_login`: the sign-in the user has yet to finish, if any. */
const deviceLogin = (vault: VaultShape, id: number) =>
  Effect.gen(function* () {
    const read = yield* vault.get(Scope.installation(id), CHATGPT_DEVICE_LOGIN);
    if (Option.isNone(read)) return Option.none<Read>();
    // The parse error would quote the JSON, which holds the device's secret id.
    const device = yield* decodeDevice(Redacted.value(read.value.value)).pipe(
      Effect.mapError(() => ({ _tag: "BadDeviceLogin", message: "does not parse" })),
    );
    return Option.some({ device, version: read.value.version });
  }).pipe(Effect.mapError(vaultFailed));

/** OpenAI's sign-in page: a stored link elsewhere is never shown, OpenAI's own page in its place. */
const SIGN_IN_PAGE = `${HOSTS.signIn}/codex/device`;
const signInPage = (url: string) => (url.startsWith(`${HOSTS.signIn}/`) ? url : SIGN_IN_PAGE);

const nowSecs = Effect.map(Clock.currentTimeMillis, (ms) => Math.floor(ms / 1000));

/** How much longer a 429 asks a client to wait: RFC 8628's `slow_down`, 5 seconds. */
const SLOWER_SECS = 5;

/** `interval_secs as u32`. */
const asU32 = (n: number) => Number(BigInt.asUintN(32, BigInt(Math.trunc(n))));

/**
 * `settings_view`: in the Rust's order, each provider's key, the login, then the sign-in, if its
 * code still works: one OpenAI refused, or past its expiry, is kept until a start, a cancel or a
 * login replaces it, but is not under way. `slower`: seconds past its interval this answer asks the
 * client to wait, as a 429 asks.
 */
const settingsView = (
  vault: VaultShape,
  id: number,
  slower = 0,
): Effect.Effect<SettingsView, ApiError> =>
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
    const now = yield* nowSecs;
    const device = Option.filter(yield* deviceLogin(vault, id), (r) => now < r.device.expires_at);
    return {
      api_keys,
      chatgpt: {
        login: Option.getOrNull(Option.map(login, secretView)),
        sign_in: Option.getOrNull(
          Option.map(device, ({ device: d }) => ({
            user_code: d.user_code,
            verification_url: signInPage(d.verification_url),
            interval_secs: asU32(d.interval_secs + slower),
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
  /** The owner rule, which every write across the workspace runs first. */
  readonly owners: OwnersShape;
} & RepoDeps;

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
  self: Effect.Effect<A, ProviderFailed | ApiError, R>,
): Effect.Effect<A, ApiError, R> =>
  Effect.mapError(self, (e) =>
    e._tag === "ProviderFailed" ? new BadGateway({ message: e.message }) : e,
  );

/** Keeps a started sign-in, its code as its hint: never its id, which is secret. */
const keepDevice = (vault: VaultShape, scope: Scope, device: DeviceLogin) =>
  encodeDevice(device).pipe(
    Effect.mapError(() => vaultFailed({ _tag: "BadDeviceLogin" })),
    Effect.flatMap((json) =>
      vault
        .setWithHint(scope, CHATGPT_DEVICE_LOGIN, Redacted.make(json), device.user_code)
        .pipe(Effect.mapError(vaultFailed)),
    ),
  );

const signInGone = () =>
  new Conflict({ message: "the sign-in was cancelled or started again: sign in again" });

/**
 * `write` over the sign-in read, at its version; if the row has changed, it is read once more and,
 * if still the same sign-in (re-sealed by a key rotation, or ended by another tab's refusal),
 * written over at the version it has now. Another sign-in, or none, is left as it is: `false`.
 */
const overSignIn = (
  vault: VaultShape,
  id: number,
  read: Read,
  write: (version: Uint8Array) => Effect.Effect<boolean, ApiError>,
): Effect.Effect<boolean, ApiError> =>
  Effect.flatMap(write(read.version), (written) =>
    written
      ? Effect.succeed(true)
      : Effect.flatMap(deviceLogin(vault, id), (now) =>
          Option.isSome(now) && now.value.device.device_auth_id === read.device.device_auth_id
            ? write(now.value.version)
            : Effect.succeed(false),
        ),
  );

/**
 * Ends the sign-in read without removing it: kept, its code past its expiry, so the view shows no
 * sign-in under way and the next poll asks nothing. One already past it is left as it is.
 */
const endSignIn = (vault: VaultShape, id: number, read: Read) =>
  Effect.gen(function* () {
    const now = yield* nowSecs;
    if (read.device.expires_at <= now) return;
    const ended = { ...read.device, expires_at: now };
    const json = yield* encodeDevice(ended).pipe(
      Effect.mapError(() => vaultFailed({ _tag: "BadDeviceLogin" })),
    );
    const scope = Scope.installation(id);
    yield* overSignIn(vault, id, read, (version) =>
      vault
        .setWithHintReplacing(scope, CHATGPT_DEVICE_LOGIN, Redacted.make(json), ended.user_code, {
          name: CHATGPT_DEVICE_LOGIN,
          version,
        })
        .pipe(Effect.mapError(vaultFailed)),
    );
  });

const make = (d: Deps) => {
  const { vault } = d;
  const view = (id: number) => settingsView(vault, id);
  const w = (id: number | OutOfRange): Effect.Effect<number, ApiError, CurrentCaller> =>
    workspace(id);
  return onOneClock(
    SettingsHandlers.of({
      ...repoRoutes(d),
      settings: ({ params }) => Effect.flatMap(w(params.id), view),
      setApiKey: ({ params, payload }) =>
        Effect.gen(function* () {
          const id = yield* d.owners.write(params.id);
          const provider = yield* providerOf(params.provider);
          const key = Str.trim(payload.value);
          if (key === "") return yield* new BadRequest({ message: "the key is empty" });
          const check = yield* providerError(
            d.providers.checkApiKey(provider, Redacted.make(key, { label: "api-key" })),
          );
          if (check._tag === "NotAKey") return yield* new Unprocessable({ message: check.why });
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
          const id = yield* d.owners.write(params.id);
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
          const id = yield* d.owners.write(params.id);
          const device = yield* providerError(d.providers.startChatGpt);
          yield* keepDevice(vault, Scope.installation(id), device);
          return yield* view(id);
        }),
      // See "The ChatGPT sign-in, cut and repeated" above for its calls in order and what a cut
      // after each leaves.
      pollChatgptLogin: ({ params }) =>
        Effect.gen(function* () {
          const id = yield* d.owners.write(params.id);
          const scope = Scope.installation(id);
          const read = yield* deviceLogin(vault, id);
          if (Option.isNone(read)) {
            return yield* new Conflict({ message: "no ChatGPT sign-in to finish: start one" });
          }
          const { device } = read.value;
          const polled = yield* Effect.result(d.providers.pollChatGpt(device));
          const failed = (e: ProviderFailed | ApiError) =>
            Effect.gen(function* () {
              if (e._tag !== "ProviderFailed") return yield* e;
              // OpenAI decided nothing: the sign-in stays, to be polled again.
              if (e.transient === true) return yield* new BadGateway({ message: e.message });
              // Told, not removed: only a login in its place, a start, or a cancel removes it,
              // so no refusal here can race another tab's login.
              yield* endSignIn(vault, id, read.value);
              return yield* new Unprocessable({ message: e.message });
            });
          if (polled._tag === "Failure") return yield* failed(polled.failure);
          if (polled.success._tag === "Pending") {
            return yield* settingsView(vault, id, polled.success.limited ? SLOWER_SECS : 0);
          }
          const { grant } = polled.success;
          // From the exchange to the login's write, a client gone does not stop it: the tokens
          // OpenAI issues are stored, or the request fails within the exchange's timeout. The
          // login goes in only in place of this sign-in, which goes with it, in one write.
          const stored = yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const exchanged = yield* Effect.result(d.providers.exchangeChatGpt(grant));
              if (exchanged._tag === "Failure") return yield* failed(exchanged.failure);
              const login = exchanged.success;
              return yield* overSignIn(vault, id, read.value, (version) =>
                vault
                  .setWithHintReplacing(scope, CHATGPT_LOGIN, login.json, login.hint, {
                    name: CHATGPT_DEVICE_LOGIN,
                    version,
                  })
                  .pipe(Effect.mapError(vaultFailed)),
              );
            }),
          );
          if (!stored) return yield* signInGone();
          yield* logged("a ChatGPT login was added", { installation: id });
          return yield* view(id);
        }),
      // Two deletes, as the vault deletes one secret a call: the sign-in first, so a poll's login,
      // written only in its place, lands before it and goes with the second, or not at all.
      // Repeating it is harmless; a cut between them leaves the login, which the repeat removes.
      deleteChatgptLogin: ({ params }) =>
        Effect.gen(function* () {
          const id = yield* d.owners.write(params.id);
          const scope = Scope.installation(id);
          yield* vault.delete(scope, CHATGPT_DEVICE_LOGIN).pipe(Effect.mapError(vaultFailed));
          yield* vault.delete(scope, CHATGPT_LOGIN).pipe(Effect.mapError(vaultFailed));
          yield* logged("a ChatGPT login was removed", { installation: id });
          return yield* view(id);
        }),
      repoDefaults: ({ params }) => Effect.flatMap(w(params.id), (id) => defaultsView(d, id)),
      // Applies at once, with no PR, to every repo that follows the workspace.
      setRepoDefaults: ({ params, payload }) =>
        Effect.gen(function* () {
          const id = yield* d.owners.write(params.id);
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
  | Vault
  | Settings
  | InstanceDefaults
  | ModelProviders
  | GitHubAccess
  | Workspaces
  | QueueWake
  | Pushes
  | Owners
> = Layer.effect(
  SettingsHandlers,
  Effect.gen(function* () {
    return make({
      vault: yield* Vault,
      settings: yield* Settings,
      instance: yield* InstanceDefaults,
      providers: yield* ModelProviders,
      access: yield* GitHubAccess,
      workspaces: yield* Workspaces,
      wake: yield* QueueWake,
      pushes: yield* Pushes,
      owners: yield* Owners,
    });
  }),
);
