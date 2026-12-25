// A delivery of GitHub's webhook, from its headers and raw bytes to the status GitHub is answered:
// `receive` in `crates/web/src/webhook.rs`. Its principle holds, for the queue and for the
// workspace's records alike: a lost delivery costs time, not state. A delivery marks what it
// changed for the queue to read again, and asks for an installation or a repository to be read
// again; it writes no record itself.
//
// In order: the size, the secret, the signature over the raw bytes, the JSON's few fields, then
// the queue's door and the rereads, side by side. All of it within `BUDGET`, one deadline, so
// GitHub (which waits 10 seconds) is always answered. Success is answered only for work done:
// anything not done answers a 5xx, so GitHub shows the delivery failed and the redelivery sweep
// sends it again, which is harmless, as the door's message and the rereads are both idempotent.
//
// - The vault, or WebCrypto, fails: 500, nothing done.
// - The door fails: 503. Its marks wait for the redelivery; the queue's full read covers them,
//   but not `labeled`, `forkLabeled`, `unlabeled` or `labelChanged`, which only the redelivery
//   brings.
// - The rereads fail: 503. The records wait for the redelivery, or the periodic scan.
// - `BUDGET` ends first, wherever: 503. The work in flight is interrupted, and not waited for.
// - The repository is unknown: nothing differs. The door takes any repository.
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { NoSecret } from "./errors.ts";
import { readPayload } from "./payload.ts";
import { type DoorMessage, QueueDoor } from "./QueueDoor.ts";
import { type Reread, Rereads } from "./Rereads.ts";
import { signed } from "./signature.ts";
import { plan } from "./table.ts";
import { WebhookSecret } from "./WebhookSecret.ts";

/** GitHub's own cap on a delivery. */
export const MAX_BODY_BYTES = 25 * 1024 * 1024;

/**
 * The whole of `receive`, from the secret to the door: half of the 10 seconds GitHub waits, for
 * the Worker's own start and the answer's way back.
 */
export const BUDGET = Duration.seconds(5);

/** What GitHub is answered, and why. */
export type Outcome =
  /** Done: the queue told, the rereads asked for. */
  | { readonly _tag: "Heard"; readonly status: 204 }
  | { readonly _tag: "NotJson"; readonly status: 400 }
  /** No signature, a malformed one, a wrong one: all the same. */
  | { readonly _tag: "BadSignature"; readonly status: 401 }
  /** No webhook secret is set, or an empty one: webhooks are off. */
  | { readonly _tag: "NotSetUp"; readonly status: 404 }
  | { readonly _tag: "TooLarge"; readonly status: 413 }
  /** The secret could not be read, or the HMAC not computed. */
  | { readonly _tag: "Failed"; readonly status: 500; readonly reason: string }
  /** Not done: the door or the rereads failed, or `BUDGET` ended. */
  | {
      readonly _tag: "Unavailable";
      readonly status: 503;
      readonly what: "queue" | "rereads" | "budget";
    };

/** A delivery's headers: `Headers` has this, case-insensitive. */
export interface HeaderReader {
  readonly get: (name: string) => string | null;
}

const failed = (reason: string): Outcome => ({ _tag: "Failed", status: 500, reason });
const unavailable = (what: "queue" | "rereads" | "budget"): Outcome => ({
  _tag: "Unavailable",
  status: 503,
  what,
});

/**
 * What a delivery asks of the queue and of the rereads, once read: all that outlives its body.
 * A few hundred bytes, whatever the body was.
 */
interface Dispatch {
  readonly event: string | undefined;
  readonly delivery: string;
  readonly message: Option.Option<DoorMessage>;
  readonly rereads: ReadonlyArray<Reread>;
}

/** The secret: on a fiber of its own, so a vault that hangs holds nothing of the delivery. */
const secretOf = WebhookSecret.use((s) => s.get);

/** The signature and the JSON's few fields: the only step that reads the body. */
const read = (
  secret: Redacted.Redacted<string>,
  headers: HeaderReader,
  body: Uint8Array,
): Effect.Effect<Outcome | Dispatch> =>
  Effect.gen(function* () {
    const ok = yield* Effect.result(
      signed(secret, body, headers.get("x-hub-signature-256") ?? undefined),
    );
    if (Result.isFailure(ok)) {
      return ok.failure instanceof NoSecret
        ? ({ _tag: "NotSetUp", status: 404 } as const)
        : failed(`the HMAC: ${ok.failure.reason}`);
    }
    if (!ok.success) return { _tag: "BadSignature", status: 401 } as const;
    const payload = readPayload(body);
    if (payload === undefined) return { _tag: "NotJson", status: 400 } as const;
    const event = headers.get("x-github-event") ?? undefined;
    const delivery = headers.get("x-github-delivery") ?? "";
    const { door, rereads } = plan(event, payload);
    return {
      event,
      delivery,
      rereads,
      message: Option.map(
        door,
        ({ target, ...heard }): DoorMessage => ({
          delivery,
          repoId: target.repoId,
          repo: target.repo,
          installationId: target.installationId,
          ...heard,
        }),
      ),
    };
  });

/** The door and the rereads, side by side: it holds the dispatch, and nothing of the body. */
const dispatch = (d: Dispatch): Effect.Effect<Outcome, never, QueueDoor | Rereads> =>
  Effect.gen(function* () {
    const asked = d.rereads.length === 0 ? Effect.void : Rereads.use((r) => r.ask(d.rereads));
    const knocked = Option.match(d.message, {
      onNone: () => Effect.void,
      onSome: (message) => QueueDoor.use((door) => door.deliver(message)),
    });
    const [a, k] = yield* Effect.all([Effect.result(asked), Effect.result(knocked)], {
      concurrency: 2,
    });
    if (Result.isFailure(k)) {
      yield* Effect.logWarning("the queue's door failed").pipe(
        Effect.annotateLogs({ event: d.event, delivery: d.delivery, error: k.failure.reason }),
      );
      return unavailable("queue");
    }
    if (Result.isFailure(a)) {
      yield* Effect.logWarning("the rereads failed").pipe(
        Effect.annotateLogs({ event: d.event, delivery: d.delivery, error: a.failure.reason }),
      );
      return unavailable("rereads");
    }
    return { _tag: "Heard", status: 204 } as const;
  });

/**
 * `work` on a fiber of its own, until `ms` have passed: its value, or `None` at the deadline, and
 * `None` at once with no time left, starting nothing. At the deadline, or when the caller is
 * interrupted, the fiber is asked to stop (`interruptUnsafe`, which does not wait, and needs no
 * second fiber): a dependency that ignores its interruption cannot hold the answer. The fork, the
 * join and the stop run masked, with only the work and the wait interruptible, so a caller's
 * interruption arriving between them still stops the work. Effect 4.2.1 has no `disconnect`.
 */
const bounded = <A, R>(work: Effect.Effect<A, never, R>, ms: number) =>
  ms <= 0
    ? Effect.succeedNone
    : Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkDetach(restore(work));
          const stop = Effect.sync(() => fiber.interruptUnsafe());
          const done = yield* restore(
            Fiber.join(fiber).pipe(Effect.timeoutOption(Duration.millis(ms))),
          ).pipe(Effect.onInterrupt(() => stop));
          if (Option.isNone(done)) yield* stop;
          return done;
        }),
      );

/** The answer when the deadline passes first. */
const outOfTime = Effect.as(
  Effect.logWarning("a delivery ran out of time").pipe(
    Effect.annotateLogs({ budgetMs: Duration.toMillis(BUDGET) }),
  ),
  unavailable("budget"),
);

const isDispatch = (r: Outcome | Dispatch): r is Dispatch => !("_tag" in r);

/**
 * Answers one delivery, within `BUDGET`, one deadline for all of it. Never fails: every failure
 * is an outcome, with its status. The body is read in one step; what outlives the answer (a
 * dependency that does not stop) holds only the secret's read or the dispatch, never the body.
 * Interrupting `receive` interrupts its work.
 */
export const receive = (
  headers: HeaderReader,
  body: Uint8Array,
): Effect.Effect<Outcome, never, WebhookSecret | QueueDoor | Rereads> =>
  Effect.gen(function* () {
    if (body.length > MAX_BODY_BYTES) return { _tag: "TooLarge", status: 413 } as const;
    // Elapsed time, on the monotonic clock: a request whose wall clock is read once and fixed
    // still runs out of budget.
    const started = yield* Clock.monotonicTimeNanos;
    const left = Effect.map(
      Clock.monotonicTimeNanos,
      (now) => Duration.toMillis(BUDGET) - Number(now - started) / 1_000_000,
    );

    const secret = yield* bounded(Effect.result(secretOf), yield* left);
    if (Option.isNone(secret)) return yield* outOfTime;
    if (Result.isFailure(secret.value)) return failed(secret.value.failure.reason);
    if (Option.isNone(secret.value.success)) return { _tag: "NotSetUp", status: 404 } as const;

    // WebCrypto and the scan: work that cannot hang, and a synchronous scan no timeout could cut.
    // What time it takes comes out of what is left for the dispatch.
    const r = yield* read(secret.value.success.value, headers, body);
    if (!isDispatch(r)) return r;

    const outcome = yield* bounded(dispatch(r), yield* left);
    return Option.isSome(outcome) ? outcome.value : yield* outOfTime;
  });
