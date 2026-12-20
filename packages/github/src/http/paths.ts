// Names as parts of a URL: each percent-encoded, so no character of a name can make a request
// ask for another resource. A name that holds a lone surrogate, which no URL can carry
// (`encodeURIComponent` throws on it), is a typed failure, never a thrown defect.
import * as Effect from "effect/Effect";
import { GitHubFailed } from "../errors.ts";

/** `s` percent-encoded, or `undefined` for a string no URL can carry: a lone surrogate. */
const encoded = (s: string): string | undefined =>
  s.isWellFormed() ? encodeURIComponent(s) : undefined;

const unencodable = (what: string) =>
  new GitHubFailed({ reason: `${what}: a name no URL can carry` });

/** `s` as one percent-encoded part of a path or query, or failing for one no URL can carry. */
export const part = (s: string, what = "a name"): Effect.Effect<string, GitHubFailed> => {
  const e = encoded(s);
  return e === undefined ? Effect.fail(unencodable(what)) : Effect.succeed(e);
};

/**
 * `ref` for a path: each of its segments percent-encoded, its slashes kept, as GitHub's routes
 * that end in a ref read them. A branch may be named `topic#42` or `a?b`: sent as it is, what
 * follows the `#` or `?` never reaches GitHub, and the request is for another ref.
 */
export const refPath = (ref: string): Effect.Effect<string, GitHubFailed> =>
  ref.isWellFormed()
    ? Effect.succeed(ref.split("/").map(encodeURIComponent).join("/"))
    : Effect.fail(unencodable(`ref ${JSON.stringify(ref)}`));

/**
 * A name GitHub gave, as one segment of a path: percent-encoded, so no character of it can make
 * the request ask for another resource, and no account is refused for its name (an Enterprise
 * Managed User's `name_shortcode`, a legacy `a_b`). `undefined` for a name no URL can hold as a
 * segment of its own: empty, `.`, `..`, or one with a lone surrogate.
 */
export const segment = (name: string): string | undefined =>
  name === "" || name === "." || name === ".." ? undefined : encoded(name);

/**
 * Whether `name` reads as a person's GitHub login, as `segment` takes one: letters and digits,
 * with single hyphens or underscores between them (an Enterprise Managed User's `name_shortcode`,
 * a legacy `a_b`), 39 at most. A bot's `<slug>[bot]`, a space, a slash or any other character
 * is none.
 */
export const isLogin = (name: string): boolean =>
  /^[A-Za-z0-9](?:[A-Za-z0-9]|[-_](?=[A-Za-z0-9])){0,38}$/.test(name);
