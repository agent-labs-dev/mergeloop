// What a job's agent calls its model with (`crates/mergepatrol/src/credentials.rs`): for OpenAI's
// models the workspace's ChatGPT login when it has one, else the workspace's API key for the
// provider. The model proxy asks it for each call.
//
// The plan's token, by one rule. A job cannot renew a token, so one is handed out as it is while it
// lives longer than a job can need (`FRESH_FOR_SECS`); otherwise it is renewed. Each renewal spends
// a refresh token, so none is renewed twice within `RENEWAL_COOLDOWN_SECS`, whatever the token
// says (the time of the last renewal is kept with the login). Within the cooldown, or right after a
// renewal, the token is the freshest the provider gives, and is handed out while it is valid at
// all: a provider whose tokens live less than `FRESH_FOR_SECS` is not left unused. The workspace
// chose its login: a job never runs on the API key in its place; a login that cannot be used is an
// error that says to sign in again. Renewing spends the login's refresh token, which works once, so
// there is one writer per workspace:
// `Renewals` serialises the renewals (in production across isolates, by the durable object that
// serves it), and the writer reads the login again once it holds it, since another may have just
// renewed it. The renewed login is written only over the login it renewed (the vault's
// compare-and-swap): a login signed in again, or removed, while the renewal was on its way stays
// as the user left it. The Rust wrote over it. A row the vault only sealed again (its keys
// rotating) still holds the login renewed, known by the refresh token just spent, and is written
// over.
import { Provider } from "@mergeloop/core";
import { apiKeySecret, CHATGPT_LOGIN, Scope, Vault } from "@mergeloop/vault";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { ModelProviders, ProviderFailed, RefreshRefused, StoredLogin } from "./Providers.ts";

/** What an access token must still have left when a job gets it: the job cannot renew it. */
export const FRESH_FOR_SECS = 2 * 60 * 60;

/** How long after a renewal the login is not renewed again, whatever its token says. */
export const RENEWAL_COOLDOWN_SECS = 10 * 60;

/**
 * How many times one renewal writes again over a row the vault sealed again under it. The vault
 * seals a row again once for each change of its keys, so more than one in a renewal is already
 * two changes of keys within it.
 */
export const RESEALS = 4;

/**
 * After a renewal that failed for now (anything but the provider's refusal of the refresh token),
 * how long its writer waits before it asks the provider again: meanwhile a login still valid is
 * handed out as it is, and an expired one fails at once.
 */
export const RENEWAL_BACKOFF_SECS = 30;

/** How long a login must still be valid to be handed out as it is when its renewal failed. */
export const FALLBACK_MIN_SECS = 60;

/** SHA-256 of `text`, in hex: what is kept of a refused refresh token, never the token. */
export const digestOf = (text: string) =>
  Effect.promise(async () => {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
  });

/** How often, and how far apart, a renewed login's write is tried again when the vault fails it. */
export const WRITE_RETRIES = 3;
export const WRITE_RETRY_BASE = Duration.millis(200);

/** A job's credential for its provider. Secret values are `Redacted`. */
export type ModelCredential =
  | { readonly kind: "apiKey"; readonly key: Redacted.Redacted<string> }
  | {
      readonly kind: "chatgpt";
      readonly accessToken: Redacted.Redacted<string>;
      readonly accountId: string;
      /** Unix seconds; `FRESH_FOR_SECS` away when handed out, unless the provider's tokens live less. */
      readonly expiresAt: number;
    };

/** The vault could not be read: the job cannot be given its credential. */
export class CredentialsFailed extends Data.TaggedError("CredentialsFailed")<{
  readonly message: string;
}> {}

/** What a job is given of a login: its access token, its account, and when the token expires. */
export interface LoginGrant {
  readonly access_token: string;
  readonly account_id: string;
  /** Unix seconds. */
  readonly expires_at: number;
}

/** `login`'s grant alone: nothing of its refresh token or its email. */
const grantOf = (login: LoginGrant): LoginGrant => ({
  access_token: login.access_token,
  account_id: login.account_id,
  expires_at: login.expires_at,
});

/**
 * One renewal of a workspace's login at a time. What the real one, the durable object the
 * Worker's wiring binds, must give:
 * - one writer per workspace across every isolate: `renew` runs for one caller at a time, and the
 *   next caller runs only once it has ended, so a refresh token is never spent twice at once;
 * - `renew` run to its end once begun, though its caller is gone: the object runs it as its own
 *   work, kept past the request (`waitUntil`), since a refresh token the provider has spent and the
 *   vault has not yet replaced leaves no login at all;
 * - nothing past that: the vault's compare-and-swap decides between a renewal and the user
 *   signing in again or out, so a lock lost (an evicted object, a deploy) costs at most a
 *   renewal that finds its login replaced and reads the vault again.
 */
export class Renewals extends Context.Service<
  Renewals,
  {
    /**
     * The workspace's login after `renew`, run by the one writer of `scope`'s renewals. A writer
     * elsewhere (`remote`) runs its own renewal in its place, and answers its grant, or its error.
     */
    readonly exclusive: <E, R>(
      scope: Scope,
      renew: Effect.Effect<Option.Option<LoginGrant>, E, R>,
    ) => Effect.Effect<Option.Option<LoginGrant>, E | RenewalFailed | RefreshRefused, R>;
  }
>()("@mergeloop/handlers/Renewals") {
  /** One writer per scope within this isolate: for tests, and the port's model. */
  static readonly memory: Layer.Layer<Renewals> = Layer.sync(Renewals, () => {
    const locks = new Map<string, Semaphore.Semaphore>();
    return Renewals.of({
      exclusive: (scope, renew) => {
        const k = Scope.key(scope);
        let lock = locks.get(k);
        if (lock === undefined) {
          lock = Semaphore.makeUnsafe(1);
          locks.set(k, lock);
        }
        return lock.withPermits(1)(renew);
      },
    });
  });

  /**
   * The one writer elsewhere, a durable object of `scope`'s, which renews the login itself
   * (`ModelCredentials.renewedLogin`) and answers what it found (`RenewalAnswer`). A caller's own
   * renewal is never run here: no refresh token is spent but by that writer. Callers of one scope
   * in this isolate wait on the one ask in flight; once it has answered, the next call asks anew,
   * whatever it answered.
   */
  static readonly remote = (
    ask: (scope: Scope) => Effect.Effect<RenewalAnswer, unknown>,
  ): Layer.Layer<Renewals> =>
    Layer.sync(Renewals, () => {
      const inFlight = new Map<
        string,
        Effect.Effect<Option.Option<LoginGrant>, RenewalFailed | RefreshRefused>
      >();
      return Renewals.of({
        exclusive: (scope) =>
          Effect.suspend(() => {
            const k = Scope.key(scope);
            const had = inFlight.get(k);
            if (had !== undefined) return had;
            const asked = Effect.runSync(
              Effect.cached(
                ask(scope).pipe(
                  Effect.mapError(
                    () =>
                      new RenewalFailed({
                        kind: "read",
                        message: "the login's writer could not be reached",
                      }),
                  ),
                  Effect.flatMap(fromAnswer),
                  Effect.ensuring(Effect.sync(() => inFlight.delete(k))),
                ),
              ),
            );
            inFlight.set(k, asked);
            return asked;
          }),
      });
    });
}

/**
 * What the writer of a workspace's renewals answers: its login's grant after (`Login`: the access
 * token, the account and the expiry, nothing of its refresh token or its email), none, the
 * provider's refusal of the login's refresh token (`Refused`, which no retry changes), or a failure
 * of this renewal alone (`Failed`: an outage, a rate limit, the cooldown's "not yet", an answer or
 * a vault that did not read), which a later call may try past.
 */
export type RenewalAnswer =
  | ({ readonly _tag: "Login" } & LoginGrant)
  | { readonly _tag: "None" }
  | { readonly _tag: "Refused"; readonly message: string }
  | {
      readonly _tag: "Failed";
      readonly kind: RenewalFailed["kind"];
      readonly message: string;
      readonly transient?: boolean;
    };

/** A renewal its writer elsewhere could not make, said as that writer's error was. */
export class RenewalFailed extends Data.TaggedError("RenewalFailed")<{
  readonly kind: "credentials" | "provider" | "read";
  readonly message: string;
  readonly transient?: boolean;
}> {}

export const fromAnswer = (
  a: RenewalAnswer,
): Effect.Effect<Option.Option<LoginGrant>, RenewalFailed | RefreshRefused> =>
  a._tag === "Refused"
    ? Effect.fail(new RefreshRefused({ message: a.message }))
    : a._tag === "None"
      ? Effect.succeed(Option.none())
      : a._tag === "Login"
        ? Effect.succeed(Option.some(grantOf(a)))
        : Effect.fail(new RenewalFailed(a));

/** `ModelCredentials.renewedLogin`'s outcome, as the writer answers it over its binding. */
export const answerOf = <E extends { readonly _tag: string }>(
  exit: Exit.Exit<Option.Option<LoginGrant>, E>,
): RenewalAnswer => {
  if (Exit.isSuccess(exit))
    return Option.match(exit.value, {
      onNone: (): RenewalAnswer => ({ _tag: "None" }),
      onSome: (login): RenewalAnswer => ({ _tag: "Login", ...grantOf(login) }),
    });
  const e = Cause.findErrorOption(exit.cause);
  if (Option.isSome(e) && e.value._tag === "RefreshRefused")
    return { _tag: "Refused", message: (e.value as unknown as RefreshRefused).message };
  if (Option.isSome(e) && e.value._tag === "CredentialsFailed")
    return {
      _tag: "Failed",
      kind: "credentials",
      message: (e.value as unknown as CredentialsFailed).message,
    };
  if (Option.isSome(e) && e.value._tag === "ProviderFailed") {
    const p = e.value as unknown as ProviderFailed;
    return {
      _tag: "Failed",
      kind: "provider",
      message: p.message,
      ...(p.transient === undefined ? {} : { transient: p.transient }),
    };
  }
  // A login that did not read where the writer is: said as one that does not read here.
  return {
    _tag: "Failed",
    kind: "credentials",
    message: "the workspace's ChatGPT login could not be read",
  };
};

const decodeLogin = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredLogin));

/** A writer's error elsewhere, as the error it was there, so it is said the same. */
const fromRenewal = (e: RenewalFailed) =>
  e.kind === "credentials"
    ? new CredentialsFailed({ message: e.message })
    : e.kind === "provider"
      ? new ProviderFailed({
          message: e.message,
          ...(e.transient === undefined ? {} : { transient: e.transient }),
        })
      : e;

export class ModelCredentials extends Context.Service<
  ModelCredentials,
  {
    /** The credential for `provider` in `scope`; none when the workspace has none. */
    readonly credential: (
      scope: Scope,
      provider: Provider.Provider,
    ) => Effect.Effect<Option.Option<ModelCredential>, CredentialsFailed>;
    /**
     * The workspace's ChatGPT login as a job may have it, renewed first if the rule says so; none
     * with none. What the writer of a workspace's renewals runs (`Renewals.remote`), its errors as
     * they are (`answerOf`).
     */
    readonly renewedLogin: (
      scope: Scope,
    ) => Effect.Effect<Option.Option<LoginGrant>, { readonly _tag: string }>;
  }
>()("@mergeloop/handlers/ModelCredentials") {
  static readonly layer: Layer.Layer<ModelCredentials, never, Vault | ModelProviders | Renewals> =
    Layer.effect(
      ModelCredentials,
      Effect.gen(function* () {
        const vault = yield* Vault;
        const providers = yield* ModelProviders;
        const renewals = yield* Renewals;
        /** Each scope's time before which its writer asks the provider nothing, after a failure. */
        const backoff = new Map<string, number>();
        /**
         * Each scope's refresh token the provider refused, by its digest, never the token, and
         * what the provider said: kept in memory, by the one writer.
         */
        const refused = new Map<string, { readonly digest: string; readonly message: string }>();
        /** Whether `login`, at `at`, may still be handed out on a renewal that failed. */
        const stillGood = (login: StoredLogin, at: number) =>
          at + FALLBACK_MIN_SECS <= login.expires_at;

        const nowSecs = Effect.map(Clock.currentTimeMillis, (ms) => Math.floor(ms / 1000));
        /** Whether a job can be given `login` as it is: what the rule says above. */
        const usable = (login: StoredLogin, at: number) =>
          at + FRESH_FOR_SECS < login.expires_at || (cooling(login, at) && at < login.expires_at);
        /** Whether `login` was renewed too recently to be renewed again. */
        const cooling = (login: StoredLogin, at: number) =>
          login.renewed_at !== undefined && at - login.renewed_at < RENEWAL_COOLDOWN_SECS;
        const unreachable = () =>
          new CredentialsFailed({
            message: "OpenAI's sign-in could not be reached to renew the workspace's ChatGPT login",
          });
        const unusable = () =>
          new CredentialsFailed({
            message:
              "the workspace's ChatGPT login could not be renewed: sign in again in the dashboard settings",
          });

        /** The stored login, and the row as read, for the write over it. */
        const read = (scope: Scope) =>
          Effect.gen(function* () {
            const row = yield* vault.get(scope, CHATGPT_LOGIN);
            if (Option.isNone(row)) return Option.none();
            const login = yield* decodeLogin(Redacted.value(row.value.value));
            return Option.some({ login, version: row.value.version });
          });

        /**
         * The workspace's login, renewed under the one writer if the rule says so; none if the
         * workspace has none. Read under the writer, since another may have just renewed it; one
         * signed in again during a renewal is taken in its turn.
         */
        const renewed = (scope: Scope) =>
          renewals.exclusive(
            scope,
            Effect.gen(function* () {
              for (let turn = 0; turn < 2; turn++) {
                const now = yield* read(scope);
                if (Option.isNone(now)) return Option.none<StoredLogin>();
                const at = yield* nowSecs;
                if (usable(now.value.login, at)) return Option.some(now.value.login);
                // Expired, and renewed too recently to be renewed again.
                if (cooling(now.value.login, at)) return yield* unusable();
                const k = Scope.key(scope);
                // The login the provider would be sent, by its refresh token's digest: one it
                // refused is refused again, the provider not asked, until another is signed in.
                const digest = yield* digestOf(now.value.login.refresh_token);
                const was = refused.get(k);
                if (was !== undefined && was.digest === digest)
                  return yield* new RefreshRefused({ message: was.message });
                // Backing off after a failure: a login still valid long enough is used as it is.
                if (at < (backoff.get(k) ?? 0)) {
                  if (stillGood(now.value.login, at)) return Option.some(now.value.login);
                  return yield* unreachable();
                }
                // Once the provider is asked, the refresh token is spent: its answer is written
                // whatever becomes of the caller, and a write the vault fails is tried again.
                const tried = yield* Effect.result(
                  Effect.uninterruptible(
                    Effect.gen(function* () {
                      const renewed = yield* providers.refreshChatGpt(now.value.login);
                      // Renewed when the provider answered, which may be long after `at`.
                      const login = {
                        ...(yield* decodeLogin(Redacted.value(renewed.json))),
                        renewed_at: yield* nowSecs,
                      };
                      // A write that finds another row is not yet the user's doing: the vault
                      // seals a row again when its keys rotate, which changes the row and not
                      // the login. While the stored login still holds the refresh token just
                      // spent, it is the one renewed, and the write is made over it as it now is.
                      let over = now.value;
                      for (let seal = 0; seal <= RESEALS; seal++) {
                        const wrote = yield* vault
                          .setWithHintReplacing(
                            scope,
                            CHATGPT_LOGIN,
                            JSON.stringify(login),
                            renewed.hint,
                            { name: CHATGPT_LOGIN, version: over.version },
                          )
                          .pipe(
                            Effect.retry({
                              times: WRITE_RETRIES,
                              schedule: Schedule.exponential(WRITE_RETRY_BASE),
                            }),
                          );
                        if (wrote) return { login, wrote };
                        const stored = yield* read(scope);
                        if (
                          Option.isNone(stored) ||
                          stored.value.login.refresh_token !== now.value.login.refresh_token
                        )
                          break;
                        over = stored.value;
                      }
                      return { login, wrote: false };
                    }),
                  ),
                );
                // Read again as the attempt settled: the refresh and its write may have taken long.
                const settled = yield* nowSecs;
                // The provider's refusal of this refresh token: remembered by its digest, and
                // the workspace told to sign in again.
                if (tried._tag === "Failure" && tried.failure._tag === "RefreshRefused") {
                  refused.set(k, { digest, message: tried.failure.message });
                  return yield* Effect.fail(tried.failure);
                }
                // Failed for now: backed off, and a login still valid long enough handed out as
                // it is; else the provider could not be reached, whatever it answered.
                if (tried._tag === "Failure") {
                  backoff.set(k, settled + RENEWAL_BACKOFF_SECS);
                  if (stillGood(now.value.login, settled)) return Option.some(now.value.login);
                  return yield* unreachable();
                }
                backoff.delete(k);
                const result = tried.success;
                if (result.wrote) {
                  yield* Effect.logInfo("a ChatGPT login was renewed");
                  return settled < result.login.expires_at
                    ? Option.some(result.login)
                    : yield* unusable();
                }
                // Signed in again, or out, while it renewed: the user's login stands; it is
                // taken in its turn.
              }
              return yield* unusable();
            }),
          );

        /** The workspace's login as a job may have it: as stored while usable, else renewed. */
        const login = (scope: Scope) =>
          Effect.gen(function* () {
            const first = yield* read(scope);
            if (Option.isNone(first)) return Option.none<StoredLogin>();
            if (usable(first.value.login, yield* nowSecs)) return Option.some(first.value.login);
            return yield* renewed(scope);
          });

        const key = (scope: Scope, provider: Provider.Provider) =>
          vault.get(scope, apiKeySecret(provider)).pipe(
            Effect.map(Option.map((r): ModelCredential => ({ kind: "apiKey", key: r.value }))),
            Effect.mapError(
              () =>
                new CredentialsFailed({
                  message: `the workspace's ${Provider.name(provider)} key could not be read`,
                }),
            ),
          );

        return ModelCredentials.of({
          // The writer reads the login under its lock: no read before it.
          renewedLogin: (scope) => renewed(scope),
          credential: (scope, provider) =>
            Effect.gen(function* () {
              if (provider === "openai") {
                const plan = yield* login(scope).pipe(
                  // A login that cannot be used is an error, never the key in its place. Only a
                  // provider's own refusal is said, and nothing of a login that does not read.
                  Effect.mapError((e) => (e._tag === "RenewalFailed" ? fromRenewal(e) : e)),
                  // "Sign in again" only for the provider's refusal of the refresh token, and for
                  // a login expired with nothing to try; anything else that failed while it was
                  // renewed is the provider not reached.
                  Effect.mapError((e) =>
                    e._tag === "CredentialsFailed"
                      ? e
                      : e._tag === "RefreshRefused"
                        ? unusable()
                        : e._tag === "ProviderFailed" || e._tag === "RenewalFailed"
                          ? unreachable()
                          : new CredentialsFailed({
                              message: "the workspace's ChatGPT login could not be read",
                            }),
                  ),
                );
                if (Option.isSome(plan)) {
                  return Option.some<ModelCredential>({
                    kind: "chatgpt",
                    accessToken: Redacted.make(plan.value.access_token),
                    accountId: plan.value.account_id,
                    expiresAt: plan.value.expires_at,
                  });
                }
              }
              return yield* key(scope, provider);
            }),
        });
      }),
    );
}
