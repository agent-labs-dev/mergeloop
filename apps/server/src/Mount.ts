// What the webhook's mount runs over, given the workspace stores, the vault, `fetch` and the
// objects (`RepoQueues`): `Rereads` over discovery's `ask`, the webhook secret from the vault,
// `waitUntil`, and the drain after a delivery.
import { rereads } from "@mergeloop/discovery";
import { Vault } from "@mergeloop/vault";
import { WebhookSecret } from "@mergeloop/webhooks";
import { Discovered } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import { AFTER_DELIVERY, DRAIN_AFTER_DELIVERY, HOLD_AFTER_DELIVERY_MS, once } from "./Runs.ts";
import { Background, Drain } from "./Webhooks.ts";

/**
 * `work`, one at a time: a call while one runs, until `hold` after it started, does nothing but
 * say so. A deadline on the monotonic clock rather than a flag cleared when the work ends, so a
 * run whose end never comes (a finalizer that hangs, work the platform abandons) keeps the next
 * out only until then.
 */
export const oneAtATime = (hold: Duration.Duration, what: string) => {
  let until: bigint | undefined;
  return <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const now = yield* Clock.monotonicTimeNanos;
      if (until !== undefined && now < until) {
        yield* Effect.logInfo(`${what} is running already`);
        return;
      }
      const mine = now + BigInt(Duration.toMillis(hold)) * 1_000_000n;
      until = mine;
      yield* work.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (until === mine) until = undefined;
          }),
        ),
      );
    });
};

/**
 * The drain after a delivery: one bounded run, within `AFTER_DELIVERY`, holding discovery's run
 * `HOLD_AFTER_DELIVERY_MS`, its release bounded, logged. One at a time in an isolate, until the
 * lease it holds would end: a delivery that comes while one runs starts none, as that run serves
 * its asks, or the next cron's does.
 */
export const drainAfterDelivery = Layer.effect(
  Drain,
  Effect.gen(function* () {
    // The services alone: the drain runs at the request's instant, on the request's clock.
    const vault = yield* Vault;
    const http = yield* HttpClient.HttpClient;
    const discovered = yield* Discovered;
    const single = oneAtATime(Duration.millis(HOLD_AFTER_DELIVERY_MS), "a drain after a delivery");
    const run = once("the drain after a delivery", DRAIN_AFTER_DELIVERY, AFTER_DELIVERY).pipe(
      Effect.provideService(Vault, vault),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provideService(Discovered, discovered),
    );
    return Drain.of({ once: single(run) });
  }),
);

/** The webhook's ports and what runs after its response, over `RepoQueues` and the stores. */
export const webhookServices = Layer.mergeAll(
  rereads,
  WebhookSecret.layerVault,
  Background.waitUntil,
  drainAfterDelivery,
);
