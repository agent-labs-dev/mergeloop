// GitHub's webhook, mounted: `POST /webhooks/github` runs `receive` of `@mergeloop/webhooks` on the
// request's headers and raw bytes and answers the status its outcome names, with no body. Its two
// ports are real here: `QueueDoor` over the repository's Durable Object (`RepoQueues.deliver`,
// applied there by `Delivery.ts`), `Rereads` over discovery's `ask` in D1. After the response, a
// delivery whose asks were kept, and that the object did not skip as one it applied already,
// attempts one bounded drain. The Stripe webhook stays 501.
//
// The request has one budget, `REQUEST_BUDGET` (9 seconds, of the 10 GitHub waits), measured on
// the monotonic clock from its start, which each step draws down in turn: the secret, the body,
// `receive` (whose own 5 seconds stand inside it). In order:
//
// 1. The signature header's form: absent, or not `sha256=` and 64 hex digits, is a 401, with
//    nothing read, of the body or of the secret.
// 2. `Content-Length`, when given: not digits, 400; past 25 MiB (ten digits or more), 413; unread.
// 3. The webhook secret, read once and handed to `receive`: none, 404, the body untouched; a read
//    that fails, 500; one that does not answer in what is left, 503, logged as the store's.
// 4. The body, read from the platform's request (`HttpServerRequest.toWeb`, which hands back
//    workerd's own) chunk by chunk as it comes, never allocated from a claimed length: past 25
//    MiB, 413; longer or shorter than a `Content-Length` it gave, 400; not come in what is left,
//    408, logged as the body's. Each refusal cancels the stream. The chunks are joined once at
//    the end (one chunk is not copied); a chunk under `SMALL_CHUNK` is copied into a block with
//    its neighbours and not kept, so a body cut into a million one-byte chunks holds its bytes
//    and a part more, not two hundred times them. Effect's cached body is never filled.
// 5. `receive`, within what is left: past it, 503.
//
// The isolate holds at most `BODY_BYTES_IN_FLIGHT` bytes of bodies at once, counted as they
// come and let go when the request is answered: a body that would pass it is answered 503,
// read no further, and the sweep has GitHub send it again. So a well-formed signature on real
// bytes, however many at once, cannot fill the isolate.
//
// What holds, each shown by `test/mount.test.ts` and `test/body.test.ts`:
//
// 1. A delivery does what the event table says: for every row of `packages/webhooks/src/table.ts`
//    a signed delivery to the route leaves the change marks of its row in its repository's object
//    and no other, the facts kept, the asks in D1, and the status of its outcome.
// 2. The route never answers 2xx for work it did not do. The object unreachable, or failing, or
//    the asks not kept: 5xx, so the redelivery sweep has GitHub send it again, which is
//    harmless (the object skips a delivery it applied; an ask is a set). What runs after the
//    response (`Background`) cannot change the status, and its failure is logged.
// 3. One repository's object is never addressed by another's delivery: its name is the
//    delivery's repository id and nothing else (`RepoQueues`).
// 4. Nothing unauthenticated costs more than a signature check: a signature of no form reads
//    nothing; no webhook secret reads no byte of the body; a bad signature reaches no object,
//    writes nothing to D1, and starts nothing after the response. A 25 MiB body with a bad
//    signature costs the secret's read, its bytes as they came (within the isolate's bound),
//    their one join, and one HMAC.
// 5. What runs after the response is given the services it was built with and the request's
//    clock, never the request: it runs on the context `Background` was built in.
// 6. Time: the request reads the wall clock once (`onOneClock`), D1's asks and the drain after
//    it at that instant; deadlines are elapsed time on the monotonic clock. The object reads its
//    own once per message. Nothing here reads the wall clock but through `Clock`.
import * as Cloudflare from "@alchemy.run/cloudflare";
import { WebhooksHandlers } from "@mergeloop/api/handlers";
import { onOneClock, type Stripe, stripeRoute } from "@mergeloop/handlers";
import {
  DoorMessage,
  DoorUnavailable,
  type HeaderReader,
  MAX_BODY_BYTES,
  QueueDoor,
  Rereads,
  receive,
  WebhookSecret,
} from "@mergeloop/webhooks";
import type { Billing, Workspaces } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Headers, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { RepoQueues } from "./RepoQueues.ts";

/** All a request may take: the secret, the body and `receive`, within GitHub's 10 seconds. */
export const REQUEST_BUDGET = Duration.seconds(9);

/**
 * The most body bytes the isolate holds at once, across its requests. A Worker's isolate has 128
 * MiB; a 25 MiB body costs up to three times its size at its peak (its chunks, their join, the
 * HMAC's copy of it), so 32 MiB counted keeps every body's peak, one whole delivery and part of
 * another, near 90 MiB, with room for the rest of the isolate.
 */
export const BODY_BYTES_IN_FLIGHT = 32 * 1024 * 1024;

const encode = Schema.encodeEffect(DoorMessage);

/** Work that outlives the response: workerd's `waitUntil` in the Worker. */
export class Background extends Context.Service<
  Background,
  {
    /** Starts `work` after the response, `what` naming it in the log; never fails. */
    readonly run: (what: string, work: Effect.Effect<unknown, unknown>) => Effect.Effect<void>;
  }
>()("@mergeloop/server/Background") {
  /**
   * Runs each work on the context this layer is built in (the services, their logger), with
   * the calling request's clock, and hands its promise to what `register` gives: never the
   * request's own context, which holds the request and its body.
   */
  static readonly make = <R>(
    register: Effect.Effect<(promise: Promise<unknown>) => void, never, R>,
  ): Layer.Layer<Background, never, R> =>
    Layer.effect(
      Background,
      Effect.gen(function* () {
        const built = yield* Effect.context<never>();
        const registering = yield* Effect.context<R>();
        return Background.of({
          run: (what, work) =>
            Effect.gen(function* () {
              const clock = yield* Clock.Clock;
              const hand = yield* Effect.provide(register, registering);
              const promise = Effect.runPromiseWith(built)(
                logged(what, work).pipe(Effect.provideService(Clock.Clock, clock)),
              );
              yield* Effect.sync(() => hand(promise));
            }),
        });
      }),
    );

  /** workerd's `waitUntil`, on the live event's execution context. */
  static readonly waitUntil = Background.make(
    Effect.map(Cloudflare.WorkerExecutionContext, (ctx) => (promise) => ctx.raw.waitUntil(promise)),
  );
}

/** `work`, whose failure, or defect, is logged and goes no further. */
export const logged = (what: string, work: Effect.Effect<unknown, unknown>) =>
  work.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) =>
      Effect.logError(`${what} failed`).pipe(Effect.annotateLogs({ cause })),
    ),
  );

/** The bounded drain a delivery that asked for a reread attempts after its response. */
export class Drain extends Context.Service<
  Drain,
  { readonly once: Effect.Effect<unknown, unknown> }
>()("@mergeloop/server/Drain") {}

/** A request's headers, as `receive` reads them. */
const headerReader = (headers: Headers.Headers): HeaderReader => ({
  get: (name) => Option.getOrNull(Headers.get(headers, name)),
});

const empty = (status: number) => HttpServerResponse.empty({ status });

/** A signature header of GitHub's form: `sha256=` and 64 hex digits. */
const SIGNATURE = /^sha256=[0-9a-fA-F]{64}$/;

/**
 * `Content-Length` as the request gives it: `undefined` without one, a number within the limit,
 * or the answer to one that is not.
 */
const lengthOf = (
  headers: Headers.Headers,
): number | undefined | HttpServerResponse.HttpServerResponse => {
  const given = Option.getOrUndefined(Headers.get(headers, "content-length"));
  if (given === undefined) return undefined;
  if (!/^[0-9]+$/.test(given)) return empty(400);
  if (given.length >= 10) return empty(413);
  const length = Number(given);
  return length > MAX_BODY_BYTES ? empty(413) : length;
};

/** Why a body was refused as it came. */
export class Refused extends Error {
  constructor(readonly status: 400 | 413 | 503) {
    super(`refused: ${status}`);
  }
}

/** The isolate's bytes of bodies in flight, and how a request takes and gives them back. */
export interface InFlight {
  bytes: number;
}

/**
 * A chunk under this many bytes is not kept as it came: a chunk costs a couple of hundred bytes
 * to keep, whatever it holds, and a body may arrive in chunks of any size.
 */
export const SMALL_CHUNK = 4096;
/** The first block small chunks are copied into, and the largest. */
const FIRST_BLOCK = 1024;
const MAX_BLOCK = 1024 * 1024;

/**
 * The body of `web` as it comes, chunk by chunk, each counted against `inFlight` as it arrives
 * (`taken`, given back by the caller), refused past 25 MiB, past `length` when given, or past the
 * isolate's bound; joined once at the end. Interrupted or refused, it cancels the stream.
 *
 * A chunk of `SMALL_CHUNK` bytes or more is kept as it came. A smaller one is copied into a
 * block. A full block is kept whole, and followed by one an eighth the size of what such chunks
 * have brought so far (at least `FIRST_BLOCK`, at most `MAX_BLOCK`). A block part full when a
 * kept chunk comes gives up a copy of what it holds, no larger, and is filled again from its
 * start: a view of it would keep the whole block alive for each few bytes. So what is held is
 * what was counted and one block more, whatever sizes it came in and in whatever order.
 */
export const readBody = (
  web: Request,
  length: number | undefined,
  inFlight: InFlight,
  taken: { bytes: number },
) =>
  Effect.tryPromise({
    try: async (signal) => {
      if (web.body === null) {
        if ((length ?? 0) === 0) return new Uint8Array(0);
        throw new Refused(400);
      }
      const reader = web.body.getReader();
      const cancel = () => void reader.cancel().catch(() => {});
      signal.addEventListener("abort", cancel, { once: true });
      const chunks: Array<Uint8Array> = [];
      // The block small chunks are copied into, how much of it is used, and their bytes so far.
      let block: Uint8Array | undefined;
      let used = 0;
      let small = 0;
      // What the block holds takes its place among the chunks, in the order the bytes came: the
      // block itself when full, else a copy of its used part, the block kept to fill again.
      const seal = () => {
        if (block === undefined || used === 0) return;
        if (used === block.byteLength) {
          chunks.push(block);
          block = undefined;
        } else {
          chunks.push(block.slice(0, used));
        }
        used = 0;
      };
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const refusal =
            taken.bytes + value.byteLength > MAX_BODY_BYTES
              ? 413
              : length !== undefined && taken.bytes + value.byteLength > length
                ? 400
                : inFlight.bytes + value.byteLength > BODY_BYTES_IN_FLIGHT
                  ? 503
                  : undefined;
          if (refusal !== undefined) {
            cancel();
            throw new Refused(refusal);
          }
          inFlight.bytes += value.byteLength;
          taken.bytes += value.byteLength;
          if (value.byteLength >= SMALL_CHUNK) {
            seal();
            chunks.push(value);
            continue;
          }
          small += value.byteLength;
          for (let from = 0; from < value.byteLength; ) {
            if (block === undefined || used === block.byteLength) {
              seal();
              block = new Uint8Array(Math.max(FIRST_BLOCK, Math.min(MAX_BLOCK, small >> 3)));
            }
            const n = Math.min(block.byteLength - used, value.byteLength - from);
            block.set(value.subarray(from, from + n), used);
            used += n;
            from += n;
          }
        }
        seal();
        if (length !== undefined && taken.bytes !== length) throw new Refused(400);
        if (chunks.length === 0) return new Uint8Array(0);
        if (chunks.length === 1) return chunks[0] as Uint8Array;
        const body = new Uint8Array(taken.bytes);
        let at = 0;
        for (const chunk of chunks) {
          body.set(chunk, at);
          at += chunk.byteLength;
        }
        return body;
      } finally {
        signal.removeEventListener("abort", cancel);
        reader.releaseLock();
      }
    },
    catch: (cause) => cause,
  });

/** The webhooks' routes: GitHub's, here; Stripe's, `@mergeloop/handlers`' (`stripeRoute`). */
export const WebhooksLive: Layer.Layer<
  WebhooksHandlers,
  never,
  RepoQueues | Rereads | WebhookSecret | Background | Drain | Billing | Workspaces | Stripe
> = Layer.effect(
  WebhooksHandlers,
  Effect.gen(function* () {
    // The services themselves, not the context they were built in: a context would stand its
    // `Clock`, if it held one, over the request's one instant.
    const queues = yield* RepoQueues;
    const secrets = yield* WebhookSecret;
    const rereads = yield* Rereads;
    const background = yield* Background;
    const drain = yield* Drain;
    const stripe = yield* stripeRoute;
    // The isolate's, as this layer is built once an isolate.
    const inFlight: InFlight = { bytes: 0 };
    return WebhooksHandlers.of(
      onOneClock({
        github: ({ request }) =>
          Effect.gen(function* () {
            // 1, 2: what the headers say, before anything is read.
            if (
              !SIGNATURE.test(
                Option.getOrElse(Headers.get(request.headers, "x-hub-signature-256"), () => ""),
              )
            ) {
              return empty(401);
            }
            const length = lengthOf(request.headers);
            if (HttpServerResponse.isHttpServerResponse(length)) return length;
            const started = yield* Clock.monotonicTimeNanos;
            const left = Effect.map(Clock.monotonicTimeNanos, (now) =>
              Duration.millis(
                Math.max(0, Duration.toMillis(REQUEST_BUDGET) - Number(now - started) / 1_000_000),
              ),
            );
            // 3: the secret.
            const read = yield* Effect.timeoutOption(Effect.result(secrets.get), yield* left);
            if (Option.isNone(read)) {
              yield* Effect.logWarning("the webhook secret did not answer in time");
              return empty(503);
            }
            if (Result.isFailure(read.value)) {
              yield* Effect.logWarning("the webhook secret could not be read").pipe(
                Effect.annotateLogs({ error: read.value.failure.reason }),
              );
              return empty(500);
            }
            if (Option.isNone(read.value.success)) return empty(404);
            const secret = read.value.success.value;
            // 4: the body, its bytes counted while the request holds them.
            const taken = { bytes: 0 };
            return yield* Effect.gen(function* () {
              const web = yield* Effect.orDie(HttpServerRequest.toWeb(request));
              const got = yield* Effect.timeoutOption(
                Effect.result(readBody(web, length, inFlight, taken)),
                yield* left,
              );
              if (Option.isNone(got)) {
                yield* Effect.logWarning("a delivery's body did not come in time");
                return empty(408);
              }
              if (Result.isFailure(got.value)) {
                const e = got.value.failure;
                if (!(e instanceof Refused)) return yield* Effect.die(e);
                if (e.status === 503) {
                  yield* Effect.logWarning("the isolate holds as many bodies as it may");
                }
                return empty(e.status);
              }
              return yield* heard(got.value.success, secret);
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  inFlight.bytes -= taken.bytes;
                }),
              ),
            );

            // 5: `receive`, within what is left.
            function* heard(body: Uint8Array, secret: Redacted.Redacted<string>) {
              // Whether this delivery's asks were kept, and whether its object had applied it
              // already: a drain is worth its start only for asks this delivery made.
              let asked = false;
              let duplicate = false;
              const asking = Rereads.of({
                ask: (requests) =>
                  Effect.tap(
                    rereads.ask(requests),
                    Effect.sync(() => {
                      asked = true;
                    }),
                  ),
              });
              const door = QueueDoor.of({
                deliver: (message) =>
                  encode(message).pipe(
                    Effect.mapError((e) => new DoorUnavailable({ reason: `encode: ${e.message}` })),
                    Effect.flatMap((encoded) =>
                      queues
                        .deliver(message.repoId, encoded)
                        .pipe(
                          Effect.mapError(
                            (e) =>
                              new DoorUnavailable({ reason: `the object ${e.key} did not answer` }),
                          ),
                        ),
                    ),
                    Effect.tap((applied) =>
                      Effect.sync(() => {
                        duplicate = applied.outcome === "duplicate";
                      }),
                    ),
                    Effect.asVoid,
                  ),
              });
              const outcome = yield* Effect.timeoutOption(
                receive(headerReader(request.headers), body).pipe(
                  Effect.provideService(Rereads, asking),
                  Effect.provideService(QueueDoor, door),
                  Effect.provideService(
                    WebhookSecret,
                    WebhookSecret.of({ get: Effect.succeed(Option.some(secret)) }),
                  ),
                ),
                yield* left,
              );
              if (Option.isNone(outcome)) {
                yield* Effect.logWarning("a delivery ran out of the request's budget");
                return empty(503);
              }
              if (asked && !duplicate) {
                yield* background.run("the drain after a delivery", drain.once);
              }
              return empty(outcome.value.status);
            }
          }),
        stripe,
      }),
    );
  }),
);
