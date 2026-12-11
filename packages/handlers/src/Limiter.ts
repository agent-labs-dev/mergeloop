// How often one caller may ask for something that costs what others share: the one limiter of
// this package, whatever needs one. Each `Policy` is an allowance a window, and `take` spends one
// of a key's: `true` while the allowance lasts.
//
// Who uses it, and for what:
//
// - The owner rule's writes (`owners.ts`). The rule itself spends only the caller's own GitHub
//   token, so nothing a write asks of GitHub is shared. What some writes do next is: a key checked
//   with a model provider, a ChatGPT sign-in started or polled on the client id every deployment
//   shares, a Stripe checkout or portal on the deployment's Stripe account. Those take from
//   `writes` (a poll from `polls`), keyed by the caller, after the rule and before that call. Past
//   it: 429, the call not made. The limiter failing: 503, nothing done. A write that calls nothing
//   shared is not counted (`WRITES`).
// - `/api/v1` (`v1.ts`): each caller from `v1`, keyed by who they are, after the caller's check.
//   Past it: 429. The limiter failing: the call is served. It fails open: a read for another app
//   costs this deployment's own budget alone, and a limiter's hiccup should not stop it.
//
// A key is who the server knows the caller to be: a signed-in user by the GitHub user id their
// sign-in gave (a session made before sessions kept it: their login, in lower case, until its
// next hourly check gains the id, at most an hour from its next use), or a GitHub token by a digest only this deployment can compute (`Vault.keyedDigest`),
// so a counter's name says nothing to anyone who sees it. Never a header or an address the
// caller sets. Two tokens of one user are two callers: the server would have to ask GitHub whose
// each is, a request it does not otherwise make, to know.
//
// The deployment's public URL, whole, prefixes every key, so no two deployments ever share a
// count, whatever namespaces their bindings use.
//
// On a deployment, each policy is a Cloudflare rate-limit binding (`apps/server/src/RateLimits.ts`). It
// counts in each Cloudflare location apart, and the counts never combine: a key that reaches N
// locations may be served N times its allowance in a window; within one, a burst may pass its
// limit while the location's count catches up. `Limiter.memory` counts exactly, in one isolate:
// the tests', with their clock.
import type { Caller } from "@mergeloop/auth";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

/** What is counted, each its own allowance. */
export type Policy = "writes" | "polls" | "v1";

/** An allowance: `limit` takes each `periodSecs`, as Cloudflare's binding takes them (10 or 60). */
export interface Allowance {
  readonly limit: number;
  readonly periodSecs: 10 | 60;
}

/**
 * The allowances. `writes`: a caller's writes that call a shared service, 10 a minute. `polls`: a
 * caller's ChatGPT sign-in polls, one a second, as fast as OpenAI ever asks (its interval is at
 * least a second), so a sign-in never meets it. `v1`: the Rust's 5,000 an hour per caller, as a
 * minute's share, rounded up: 84 (5,040 an hour), without the Rust's hour-long burst.
 */
export const POLICIES: Readonly<Record<Policy, Allowance>> = {
  writes: { limit: 10, periodSecs: 60 },
  polls: { limit: 60, periodSecs: 60 },
  v1: { limit: 84, periodSecs: 60 },
};

/** The limiter could not count: down, slow past `TAKE_MS`, or answering out of its shape. */
export class LimiterDown extends Data.TaggedError("LimiterDown")<{ readonly reason: string }> {}

/**
 * How long a take may wait before the limiter counts as down: a second. The binding answers from
 * a count in the same process, in well under a millisecond where it is up; a second is a hang.
 */
export const TAKE_MS = 1_000;

export interface LimiterShape {
  /** Spends one of `key`'s allowance under `policy`: `true` while it lasts. */
  readonly take: (policy: Policy, key: string) => Effect.Effect<boolean, LimiterDown>;
}

/** A binding's call, as `Api.ts` makes it: anything at all may come back, or be thrown. */
export type BindingCall = (key: string) => Effect.Effect<unknown, unknown>;

/** `answer` read as the binding documents it: `{ success: boolean }`, else `undefined`. */
const decision = (answer: unknown): boolean | undefined =>
  typeof answer === "object" &&
  answer !== null &&
  typeof (answer as { readonly success?: unknown }).success === "boolean"
    ? (answer as { readonly success: boolean }).success
    : undefined;

export class Limiter extends Context.Service<Limiter, LimiterShape>()(
  "@mergeloop/handlers/Limiter",
) {
  /**
   * The deployment's: each policy's binding. Whatever goes wrong with a call, it is `LimiterDown`,
   * its reason saying which: the call throwing, failing, dying or interrupting itself (`failed`),
   * not answering within `TAKE_MS` (`timed out`), or answering anything but `{ success: boolean }`
   * (`answered <what>`). Only an interruption from outside passes through.
   */
  static fromBindings(bindings: Readonly<Record<Policy, BindingCall>>): Layer.Layer<Limiter> {
    return Layer.succeed(
      Limiter,
      Limiter.of({
        take: (policy, key) => {
          const down = (why: string) => new LimiterDown({ reason: `${policy}: ${why}` });
          // The policy named in the key too: were two policies' namespaces ever one, their counts
          // would still be apart.
          return Effect.suspend(() => bindings[policy](`${policy}|${key}`)).pipe(
            // An interruption from outside never reaches here; one the binding makes is its failing.
            Effect.catchCause(() => Effect.fail(down("failed"))),
            Effect.timeoutOrElse({
              duration: TAKE_MS,
              orElse: () => Effect.fail(down("timed out")),
            }),
            Effect.flatMap((answer) => {
              const success = decision(answer);
              return success === undefined
                ? Effect.fail(down(`answered ${answer === null ? "null" : typeof answer}`))
                : Effect.succeed(success);
            }),
          ) as Effect.Effect<boolean, LimiterDown>;
        },
      }),
    );
  }

  /**
   * Exact fixed windows on the clock, in memory: the tests' limiter. Its counts are this layer
   * value's, kept however often it is built, as a binding's outlive a request.
   */
  static memory(policies: Readonly<Record<Policy, Allowance>> = POLICIES): Layer.Layer<Limiter> {
    const windows = new Map<string, { readonly start: number; used: number }>();
    return Layer.succeed(
      Limiter,
      Limiter.of({
        take: (policy, key) =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            const { limit, periodSecs } = policies[policy];
            const start = now - (now % (periodSecs * 1000));
            const name = `${policy}|${key}`;
            const w = windows.get(name);
            const current = w === undefined || w.start !== start ? { start, used: 0 } : w;
            current.used++;
            windows.set(name, current);
            return current.used <= limit;
          }),
      }),
    );
  }
}

/** The label of a token's keyed digest: changing it starts every token's count afresh. */
export const TOKEN_KEY_LABEL = "limiter-token-v1";

/**
 * Who `caller` is, as a limiter's key: a signed-in user by their GitHub user id, else their login
 * in lower case; a GitHub token by `tokenDigest` of it. Each is what the caller's check
 * established, never what the request merely says.
 */
export const callerKey = (
  caller: Caller,
  tokenDigest: (token: string) => Effect.Effect<string, unknown>,
): Effect.Effect<string, LimiterDown> =>
  caller._tag === "User"
    ? Effect.succeed(
        caller.signedIn.userId === undefined
          ? `login:${caller.signedIn.login.toLowerCase()}`
          : `user:${caller.signedIn.userId}`,
      )
    : tokenDigest(Redacted.value(caller.token)).pipe(
        Effect.map((d) => `token:${d}`),
        Effect.mapError(() => new LimiterDown({ reason: "a token's key could not be computed" })),
      );

/**
 * `key` within the deployment at `publicUrl`: its origin and path, so no two deployments on one
 * Cloudflare account, on two hosts or on two paths of one, ever share a count.
 */
export const scoped = (publicUrl: string, key: string): string => {
  const url = new URL(publicUrl);
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}|${key}`;
};
