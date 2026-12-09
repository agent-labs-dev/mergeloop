import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { devRoutesAtRuntime } from "./DevRoutes.ts";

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

const refused = (why: string) =>
  new Config.ConfigError(
    new ConfigProvider.SourceError({
      message: `${PUBLIC_URL} ${why}: set it to where users reach MergeLoop, as https://mergeloop.ai.`,
    }),
  );

/**
 * The URL, its trailing slashes trimmed as `AuthConfig` trims them, if it is one MergeLoop can be
 * reached at: http or https with a host, and https outside dev, as the cookies' `Secure` and
 * GitHub's redirects need. Blanks or `///` would make an empty origin. It is returned as parsed,
 * its scheme and host in lower case: what reads it later (whether cookies are `Secure`) compares
 * text, and `HTTPS://host` is as much https as `https://host`.
 */
export const checkedUrl = (
  given: string,
  dev: boolean,
): Effect.Effect<string, Config.ConfigError> => {
  const url = given.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return Effect.fail(refused("is not a URL"));
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return Effect.fail(refused("is not http or https"));
  }
  if (parsed.host === "") return Effect.fail(refused("has no host"));
  if (!dev && parsed.protocol !== "https:") return Effect.fail(refused("is not https"));
  return Effect.succeed(parsed.href.replace(/\/+$/, ""));
};

const read = (dev: boolean): Effect.Effect<string, Config.ConfigError> =>
  Effect.gen(function* () {
    const set = yield* Config.option(Config.String(PUBLIC_URL));
    if (Option.isSome(set)) return yield* checkedUrl(set.value, dev);
    if (dev) return DEV_PUBLIC_URL;
    return yield* Effect.fail(missing());
  });

/**
 * At plan time, what the Worker is bound: the deployer's `MERGELOOP_PUBLIC_URL`, else, on a dev
 * stack alone, `DEV_PUBLIC_URL`. Unset outside dev fails the plan.
 */
export const publicUrlForStack = (dev: boolean): Effect.Effect<string, Config.ConfigError> =>
  read(dev);

/**
 * At run time, as the plan bound it: unset, the Worker does not start. A dev stack is one the
 * plan bound its dev routes to: only there may it be http.
 */
export const publicUrlAtRuntime: Effect.Effect<string, Config.ConfigError> = Effect.flatMap(
  devRoutesAtRuntime,
  (dev) =>
    Effect.flatMap(Config.option(Config.String(PUBLIC_URL)), (set) =>
      Option.isSome(set) ? checkedUrl(set.value, dev) : Effect.fail(missing()),
    ),
);
