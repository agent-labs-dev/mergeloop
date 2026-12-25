// What every handler of this package shares: the caller's workspace, failures as the Rust's
// `ApiError`, a flow's `Reply` as the response, a decoded query as the flow reads it.
import { OutOfRange } from "@mergeloop/api";
import { type ApiError, BadRequest, fromAuth, Internal, NotFound } from "@mergeloop/api/errors";
import { type AuthError, CurrentCaller, type Reply, toResponse } from "@mergeloop/auth";
import { RepoName } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { HttpServerResponse } from "effect/http";
import * as Option from "effect/Option";

/** An auth refusal as the route answers it, at the request's one instant. */
export const authError = (e: AuthError): Effect.Effect<never, ApiError> =>
  Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.flatMap(fromAuth(e, now), Effect.fail));

/**
 * `caller.workspace(id)`: the workspace, for a call across it, of a signed-in user who can access
 * it. A GitHub token is 403; a user of other workspaces 404 `no such workspace`.
 */
export const workspace = (
  id: number | OutOfRange,
): Effect.Effect<number, ApiError, CurrentCaller> =>
  Effect.flatMap(CurrentCaller, (caller) =>
    typeof id === "number"
      ? Effect.catch(caller.workspace(id), authError)
      : // A `u64` past what a number holds: no installation's, so a user's 404, a token's 403.
        Effect.catch(caller.user, authError).pipe(
          Effect.andThen(Effect.fail(new NotFound({ message: "no such workspace" }))),
        ),
  );

/**
 * `repo_name` then `caller.repo(id, repo)`: the workspace, for a call on one of its repos the
 * caller can read, a user's or a GitHub token's. A name that is no repo's is 400 `not a repo`.
 * A `u64` past what a number holds is no installation's: as an id no one has, `-1`, a user's
 * 404 `no such workspace` and a token's 404 for the repo, as the Rust answers it.
 */
export const repo = (
  id: number | OutOfRange,
  owner: string,
  name: string,
): Effect.Effect<number, ApiError, CurrentCaller> =>
  Option.match(RepoName.parse(`${owner}/${name}`), {
    onNone: () => Effect.fail(new BadRequest({ message: "not a repo" })),
    onSome: (r) =>
      Effect.flatMap(CurrentCaller, (caller) =>
        Effect.catch(caller.repo(typeof id === "number" ? id : -1, r), authError),
      ),
  });

/**
 * A store's or the vault's failure: the Rust's `?` on an `anyhow::Error`, a 500 that says only
 * `internal error`. The log gets what failed and the error's own tag and message, which name a
 * table or a scope, never a value.
 */
export const internal =
  (what: string) =>
  (e: { readonly _tag: string; readonly message?: string }): ApiError =>
    new Internal({ message: `${what}: ${e._tag}${e.message ? `: ${e.message}` : ""}` });

/** A flow's reply as the response, headers and cookies as the Rust writes them. */
export const reply = <E, R>(
  flow: Effect.Effect<Reply, E, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, R> => Effect.map(flow, toResponse);

/**
 * A decoded query or form as the flow reads its fields: each key the route's schema decoded,
 * its value as text. A key the client left out stays out.
 */
export const fieldsOf = (decoded: {
  readonly [k: string]: string | number | boolean | OutOfRange | undefined;
}): URLSearchParams => {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(decoded)) {
    if (v !== undefined) params.append(k, v instanceof OutOfRange ? v.digits : String(v));
  }
  return params;
};
