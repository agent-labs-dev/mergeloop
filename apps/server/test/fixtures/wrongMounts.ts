// Mounts that are wrong in one way each, kept so the walk is seen to reject them
// (`mount.test.ts`). None is used outside the tests.
import { notImplementedPort, WebhooksHandlers } from "@mergeloop/api/handlers";
import { Heard, StoreError } from "@mergeloop/store";
import { DoorMessage, type DoorMessageEncoded, Rereads } from "@mergeloop/webhooks";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { applyMessage } from "../../src/Delivery.ts";
import { Background, Drain, logged, WebhooksLive } from "../../src/Webhooks.ts";
import { type Apply, applyInTransaction } from "../mount/harness.ts";

/** Answers 204 to every delivery, and delivers nothing. */
export const answersWithoutDelivering = Layer.succeed(
  WebhooksHandlers,
  WebhooksHandlers.of({
    github: ({ request }) =>
      Effect.as(Effect.orDie(request.arrayBuffer), HttpServerResponse.empty({ status: 204 })),
    stripe: notImplementedPort("webhooks").stripe,
  }),
);

/** Addresses the object by the repository's name, as the delivery spells it, not by its id. */
export const addressedByName = (_repoId: number, message: DoorMessageEncoded): string =>
  `${message.repo.owner}/${message.repo.name}`;

/** Asks for the rereads after the response, in the work that outlives it, and answers at once. */
export const asksAfterResponse = WebhooksLive.pipe(
  Layer.provide(
    Layer.effect(
      Rereads,
      Effect.gen(function* () {
        const rereads = yield* Rereads;
        const background = yield* Background;
        return Rereads.of({
          ask: (requests) => background.run("the asks", rereads.ask(requests)),
        });
      }),
    ),
  ),
);

/** Applies a message in the object with no transaction around it. */
export const appliesOutsideATransaction: Apply = (obj, encoded) =>
  Effect.gen(function* () {
    const message = yield* Schema.decodeUnknownEffect(DoorMessage)(encoded);
    return yield* applyMessage(message, yield* Clock.currentTimeMillis, obj.alarm);
  }).pipe(Effect.provide(obj.context));

/** Clears a fact by its PR, kind and label, whatever generation was read. */
export const clearIgnoringGeneration = Layer.effect(
  Heard,
  Effect.gen(function* () {
    const real = yield* Heard;
    const sql = yield* SqlClient.SqlClient;
    return Heard.of({
      ...real,
      clear: (taken) =>
        Effect.forEach(
          taken,
          (t) => sql`DELETE FROM heard_facts WHERE pr = ${t.fact.pr} AND kind = ${t.fact.kind}`,
        ).pipe(
          Effect.as(taken.length),
          Effect.mapError((cause) => new StoreError({ message: "clear", cause })),
        ),
    });
  }),
).pipe(Layer.provide(Heard.layer));

/** Keeps a fork PR's labeled head among the facts' one cap: pushes and labels evict it. */
export const forkHeadsUnderOneCap: Apply = (obj, encoded) =>
  Effect.gen(function* () {
    const applied = yield* applyInTransaction(obj, encoded);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM label_heads WHERE rowid IN (SELECT rowid FROM label_heads
      ORDER BY rowid LIMIT max(0, (SELECT count(*) FROM label_heads)
        + (SELECT count(*) FROM heard_facts) - 1000))`;
    return applied;
  }).pipe(Effect.provide(obj.context));

/**
 * Hands what outlives the response the request, as `waitUntil` does when given the caller's
 * context: the request, and whatever it holds, live as long as the work.
 */
export const requestToBackground = (held: Array<Promise<unknown>>) =>
  Layer.succeed(
    Background,
    Background.of({
      run: (what, work) =>
        Effect.contextWith((context: Context.Context<never>) =>
          Effect.flatMap(Effect.serviceOption(HttpServerRequest.HttpServerRequest), (request) =>
            Effect.sync(() => {
              held.push(
                Effect.runPromiseWith(context)(
                  logged(
                    what,
                    Effect.andThen(
                      Effect.sync(() => request),
                      work,
                    ),
                  ),
                ),
              );
            }),
          ),
        ),
    }),
  );

/** Reads the whole body before the webhook secret is looked up, then answers as the mount does. */
export const bodyBeforeSecret = Layer.effect(
  WebhooksHandlers,
  Effect.map(WebhooksHandlers, (real) =>
    WebhooksHandlers.of({
      ...real,
      github: (args) =>
        Effect.flatMap(Effect.orDie(args.request.arrayBuffer), () => real.github(args)),
    }),
  ),
).pipe(Layer.provide(WebhooksLive));

/** Starts the drain after a delivery before its asks are kept. */
export const drainBeforeAsks = WebhooksLive.pipe(
  Layer.provide(
    Layer.effect(
      Rereads,
      Effect.gen(function* () {
        const rereads = yield* Rereads;
        const background = yield* Background;
        const drain = yield* Drain;
        return Rereads.of({
          ask: (requests) =>
            Effect.andThen(background.run("the early drain", drain.once), rereads.ask(requests)),
        });
      }),
    ),
  ),
);
