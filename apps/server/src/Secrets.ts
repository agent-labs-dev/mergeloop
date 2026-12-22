// The Worker's secrets, as the plan binds them and the running Worker reads them back, as
// `PublicUrl.ts` does its URL: the vault's master keys, and the setup token.
import { SETUP_TOKEN_ENV } from "@mergeloop/auth";
import { STRIPE_ENV, stripeConfig } from "@mergeloop/handlers";
import { SECRET_KEY_ENV } from "@mergeloop/vault";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { DEV_ROUTES, devRoutesAtRuntime } from "./DevRoutes.ts";
import { DEV_SEAMS, devSeamsForStack } from "./DevSeams.ts";
import { QUEUE_SWITCH } from "./Hosted.ts";
import { PUBLIC_URL, publicUrlForStack } from "./PublicUrl.ts";
import {
  REVIEW_SWITCH,
  reviewSwitchForStack,
  SANDBOX_SWITCH,
  sandboxSwitchForStack,
} from "./Runners.ts";

export { SECRET_KEY_ENV as SECRET_KEY, SETUP_TOKEN_ENV as SETUP_TOKEN };

/**
 * A dev stack's master key, its own: dev data is throwaway, and a dev stack binds this one only
 * when its deployer set none. A deploy never falls back to it.
 */
export const DEV_SECRET_KEY = "ZGV2LW9ubHktbWVyZ2Vsb29wLW1hc3Rlci1rZXkhISE=";

const missing = () =>
  new Config.ConfigError(
    new ConfigProvider.SourceError({
      message: `${SECRET_KEY_ENV} is not set: generate one with \`openssl rand -base64 32\`, and keep it: it decrypts the stored secrets. Only a dev stack defaults it.`,
    }),
  );

/** The dev stack's own key, given to anything else: it is in the source, so it is no secret. */
const devKeyOutsideDev = () =>
  new Config.ConfigError(
    new ConfigProvider.SourceError({
      message: `${SECRET_KEY_ENV} is the dev stack's own key, which is in the source: generate one with \`openssl rand -base64 32\`.`,
    }),
  );

const readKey = (dev: boolean): Effect.Effect<Redacted.Redacted<string>, Config.ConfigError> =>
  Effect.gen(function* () {
    const set = yield* Config.option(Config.Redacted(SECRET_KEY_ENV));
    if (Option.isSome(set)) {
      const isDevKey = Redacted.value(set.value)
        .split(",")
        .some((k) => k.trim() === DEV_SECRET_KEY);
      if (isDevKey && !dev) return yield* Effect.fail(devKeyOutsideDev());
      return set.value;
    }
    if (dev) return Redacted.make(DEV_SECRET_KEY, { label: SECRET_KEY_ENV });
    return yield* Effect.fail(missing());
  });

/** At plan time, what the Worker is bound: the deployer's key, else, on a dev stack alone, its own. */
export const secretKeyForStack = (dev: boolean) => readKey(dev);

/**
 * At run time, as the plan bound it: unset, the Worker does not start. A dev stack is one the
 * plan bound its dev routes to: only there may the key be its own.
 */
export const secretKeyAtRuntime = Effect.flatMap(devRoutesAtRuntime, (dev) =>
  Effect.flatMap(Config.option(Config.Redacted(SECRET_KEY_ENV)), (set) =>
    Option.isSome(set) ? readKey(dev) : Effect.fail(missing()),
  ),
);

/**
 * At plan time, the deployer's setup token, to bind as a secret; `None` binds nothing, and setup
 * stays off. The running Worker reads it with `SetupToken.layerConfig`, which holds it to
 * `strongSetupToken`.
 */
export const setupTokenForStack: Effect.Effect<
  Option.Option<Redacted.Redacted<string>>,
  Config.ConfigError
> = Config.option(Config.Redacted(SETUP_TOKEN_ENV));

/** The deployment's repo defaults, `InstanceDefaults.layerConfig` reads: bound as given, if given. */
export const INSTANCE_DEFAULTS = [
  "MERGELOOP_LABEL",
  "MERGELOOP_BATCH_SIZE",
  "MERGELOOP_PROVIDER",
  "MERGELOOP_MODEL",
  "MERGELOOP_EFFORT",
] as const;

/** At plan time, each of `INSTANCE_DEFAULTS` the deployer set. */
export const instanceDefaultsForStack: Effect.Effect<
  Record<string, string>,
  Config.ConfigError
> = Effect.map(
  Effect.forEach(INSTANCE_DEFAULTS, (name) =>
    Effect.map(Config.option(Config.String(name)), (v) => [name, v] as const),
  ),
  (pairs) =>
    Object.fromEntries(pairs.flatMap(([n, v]) => (Option.isSome(v) ? [[n, v.value]] : []))),
);

/**
 * At plan time, Stripe's bindings, which turn hosted billing on: the secret key and the webhooks'
 * secret as secrets, the price as text; none when the deployer set none. Some but not all fails
 * the plan, as the Rust's start does.
 */
export const stripeForStack: Effect.Effect<
  Record<string, string | Redacted.Redacted<string>>,
  Config.ConfigError
> = Effect.map(stripeConfig, (c) =>
  Option.match(c, {
    onNone: () => ({}),
    onSome: (s) => ({
      [STRIPE_ENV[0]]: s.secretKey,
      [STRIPE_ENV[1]]: s.webhookSecret,
      [STRIPE_ENV[2]]: s.price,
    }),
  }),
);

/**
 * At plan time, whether this deployment's queues run (`MERGELOOP_QUEUE`, `Hosted.ts`): only when
 * the deployer set it to `true`; a dev stack's run. Unset, a deployment takes deliveries and
 * records them, and writes nothing to GitHub.
 */
export const queueSwitchForStack = (dev: boolean) =>
  Effect.map(Config.option(Config.String(QUEUE_SWITCH)), (set) =>
    dev || Option.contains(set, "true") ? "true" : "false",
  );

/**
 * What the plan binds into the Worker: the dev routes' switch, always, so a deploy reads false;
 * the queues' switch; the sandbox's and the review's (`Runners.ts`); the public URL; the master key and a setup token as secrets; the repo
 * defaults as given; Stripe's, when billing is on.
 */
export const bindingsForStack = (dev: boolean) =>
  Effect.gen(function* () {
    const setupToken = yield* setupTokenForStack;
    return {
      [DEV_ROUTES]: dev ? "true" : "false",
      [QUEUE_SWITCH]: yield* queueSwitchForStack(dev),
      [SANDBOX_SWITCH]: yield* sandboxSwitchForStack(dev),
      [REVIEW_SWITCH]: yield* reviewSwitchForStack(dev),
      [DEV_SEAMS]: yield* devSeamsForStack(dev),
      [PUBLIC_URL]: yield* publicUrlForStack(dev),
      [SECRET_KEY_ENV]: yield* secretKeyForStack(dev),
      ...(Option.isSome(setupToken) ? { [SETUP_TOKEN_ENV]: setupToken.value } : {}),
      ...(yield* instanceDefaultsForStack),
      ...(yield* stripeForStack),
    } as Record<string, string | Redacted.Redacted<string>>;
  });

/**
 * The bindings as the running Worker reads its own: dev is the dev routes the plan bound, so a dev
 * stack's http URL and own key pass as they did at plan, and a deploy's are held to https and a
 * key of its own.
 */
export const bindingsAtRuntime = Effect.flatMap(
  Effect.gen(function* () {
    return yield* devRoutesAtRuntime;
  }),
  bindingsForStack,
);

/**
 * What the plan binds into the Sandbox Worker: the dev routes' switch, which says at run time
 * whether the stack is dev, and the vault's master keys, as a secret. Nothing else of the Api's.
 */
export const sandboxBindingsForStack = (dev: boolean) =>
  Effect.gen(function* () {
    return {
      [DEV_ROUTES]: dev ? "true" : "false",
      [SECRET_KEY_ENV]: yield* secretKeyForStack(dev),
    } as Record<string, string | Redacted.Redacted<string>>;
  });
