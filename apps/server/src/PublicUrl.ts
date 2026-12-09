import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/**
 * Where users reach MergeLoop: `MERGEPATROL_PUBLIC_URL` of the Rust, under the new name. MCP's
 * sign-in metadata, and later the OAuth metadata and the cookies' `Secure`, are made of it.
 */
export const PUBLIC_URL = "MERGELOOP_PUBLIC_URL";

/** The Rust's default, a dev stack's alone: a deploy that advertised it would send users nowhere. */
export const DEV_PUBLIC_URL = "http://localhost:8080";

/** A deploy without its public URL: a config error, which stops it and says what to set. */
const missing = () =>
  new Config.ConfigError(
    new ConfigProvider.SourceError({
      message: `${PUBLIC_URL} is not set: set it to where users reach MergeLoop, as https://mergeloop.ai. Only a dev stack defaults it, to ${DEV_PUBLIC_URL}.`,
    }),
  );

/** Trailing slashes trimmed, as `AuthConfig` trims them. */
const trimmed = (url: string) => url.replace(/\/+$/, "");

const read = (dev: boolean): Effect.Effect<string, Config.ConfigError> =>
  Effect.gen(function* () {
    const set = yield* Config.option(Config.String(PUBLIC_URL));
    if (Option.isSome(set)) return trimmed(set.value);
    if (dev) return DEV_PUBLIC_URL;
    return yield* Effect.fail(missing());
  });

/**
 * At plan time, what the Worker is bound: the deployer's `MERGELOOP_PUBLIC_URL`, else, on a dev
 * stack alone, `DEV_PUBLIC_URL`. Unset outside dev fails the plan.
 */
export const publicUrlForStack = (dev: boolean): Effect.Effect<string, Config.ConfigError> =>
  read(dev);

/** At run time, as the plan bound it: unset, the Worker does not start. */
export const publicUrlAtRuntime: Effect.Effect<string, Config.ConfigError> = read(false);
