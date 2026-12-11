// The Worker's rate-limit bindings: one a policy of `@mergeloop/handlers`' `Limiter`, each a
// Cloudflare rate-limit binding (`Cloudflare.RateLimit`), declared by Alchemy on the Worker at plan
// and read from its `env` running. Nothing to create beside the Worker: a rate-limit binding has
// no resource of its own.
//
// A binding's `namespace_id` is an integer unique within the Cloudflare account; two bindings
// with one id share counts for the same key, even across Workers. So each id is derived here from
// the deployment's public URL and the policy (`namespaceOf`): two deployments on one account, and
// a self-hoster's other Workers, almost surely use other ids, with nothing for an operator to
// choose. Whatever ids they land on, the limiter's keys begin with the deployment's whole public
// URL (`scoped`), so no two deployments ever share a count.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { type BindingCall, Limiter, POLICIES, type Policy } from "@mergeloop/handlers";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";

/** Each policy's binding, by its name on the Worker. */
export const BINDINGS: Readonly<Record<Policy, string>> = {
  writes: "LIMIT_WRITES",
  polls: "LIMIT_POLLS",
  v1: "LIMIT_V1",
  app: "LIMIT_APP",
  lookups: "LIMIT_LOOKUPS",
  signIns: "LIMIT_SIGN_INS",
};

/**
 * The namespace of `policy`'s binding for the deployment at `publicUrl`: the first 28 bits of
 * SHA-256 of its normalized URL and the policy, plus one, so a positive integer below 2^28.
 */
export const namespaceOf = (publicUrl: string, policy: Policy): Effect.Effect<number> =>
  Effect.promise(async () => {
    const url = new URL(publicUrl);
    const name = `mergeloop-limit:${url.origin}${url.pathname.replace(/\/+$/, "")}|${policy}`;
    return namespaceFrom(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(name))),
    );
  });

/** A digest's first 28 bits, plus one: from 1 to 2^28, as Cloudflare takes a positive integer. */
export const namespaceFrom = (hash: Uint8Array): number =>
  (((hash[0] ?? 0) << 20) |
    ((hash[1] ?? 0) << 12) |
    ((hash[2] ?? 0) << 4) |
    ((hash[3] ?? 0) >> 4)) +
  1;

/**
 * The bindings of the deployment at `publicUrl`, declared on the Worker, and the `Limiter` over
 * them. Provide `Cloudflare.Workers.RateLimitBinding`.
 */
export const rateLimits = (publicUrl: string) =>
  Effect.gen(function* () {
    const calls: Partial<Record<Policy, BindingCall>> = {};
    for (const policy of Object.keys(BINDINGS) as Array<Policy>) {
      const binding = yield* Cloudflare.RateLimit(BINDINGS[policy], {
        namespaceId: yield* namespaceOf(publicUrl, policy),
        simple: { limit: POLICIES[policy].limit, period: POLICIES[policy].periodSecs },
      });
      // `limit` declares `RuntimeContext`, but reads only the Worker's `env` (Alchemy's
      // `makeBindingLayer`): a type to drop, not a service to provide.
      calls[policy] = (key) => binding.limit({ key }) as Effect.Effect<unknown, unknown>;
    }
    return Limiter.fromBindings(calls as Record<Policy, BindingCall>) as Layer.Layer<Limiter>;
  });
